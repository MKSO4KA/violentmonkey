import { ErrorCode, createClient, ToolCallError } from '@violentmonkey/mcp-client';
import browser from '@/common/browser';
import { i18n, keepAlive } from '@/common';
import { SCRIPT_FAILED } from '@/common/consts';
import { extensionOptionsPage } from '@/common/safe-globals';
import { getScriptRunAt } from '@/common/script';
import {
  getScriptById, getScripts, parseScript, removeScripts, updateScriptInfo,
} from './db';
import broadcast from './broadcast';
import { addOwnCommands, addPublicCommands } from './init';
import {
  grantTab, grantedUrl, hasGrant, listGrants, listGrantedUrls, loadGrants, revokeTab,
} from './mcp-grants';
import {
  addReport, beginCall, clearExecution, dropExecutionTab, failCall, getHandlers, getResults,
  registerHandlers, restoreDocument, settleCall, unregisterHandlers,
} from './mcp-execution';
import {
  addLogs, clear as clearObserved, dropTab, getLogs, getScripts as getTabScripts,
  isCapturing, markFailed, reserveLoad, setActive,
} from './mcp-observe';
import { aliveScripts, getDefaultCustom, parseMeta, removedScripts } from './script';
import storage, { S_CODE } from './storage';
import { getTabUrl, injectableRe, tabsOnRemoved } from './tabs';
import { testScriptDetailed } from './tester';

/** Base of the connect URL: the server may print `/mcp_connect/` or the legacy `.html` */
export const MCP_CONNECT_URL = 'https://violentmonkey.github.io/mcp_connect';
const HOST = '127.0.0.1';

/** @type {{ port: number, token: string } | null} */
let pending = null;
let client = null;
let status = 'idle';
let current = null;

/** Where an approved connection is remembered, so a browser restart does not ask again. */
const S_MCP = 'mcp';
/** Attempts one round makes while the bridge of this browser may still be starting. */
const RESTORE_ATTEMPTS = 10;
const RESTORE_INTERVAL = 1000;
/**
 * Minutes to wait before the next round when the bridge is not there at all. The worker wakes
 * long after the browser may have given up, so it cannot count on being alive for one long try:
 * it leaves an alarm behind and tries again when that alarm wakes it.
 */
const RESTORE_LADDER = [1, 5, 15, 60];
const RESTORE_ALARM = 'mcp-restore';

/** Whether this worker already looked for a remembered connection. */
let restoreTried = false;

/** The one place the saved pairing is read. */
async function readSavedConnection() {
  try {
    const { [S_MCP]: saved } = await chrome.storage.local.get(S_MCP);
    return saved?.port > 0 && saved.token ? saved : null;
  } catch {
    return null; // an unreadable record simply means there is nothing to restore
  }
}

/** The one place the saved pairing is written. */
async function rememberConnection(record) {
  try {
    await chrome.storage.local.set({ [S_MCP]: record });
  } catch { /* a lost pairing is not worth breaking the connection over */ }
}

/** The one place the saved pairing is dropped. A pairing nobody saved has nothing to retry. */
function forgetConnection() {
  restoreTried = true;
  stopRestoreAlarm();
  chrome.storage.local.remove(S_MCP).catch(() => {});
}

/** The alarm name carries the step, so the ladder needs no state that a dead worker would lose. */
function scheduleRestoreAlarm(step) {
  const minutes = RESTORE_LADDER[step];
  if (minutes) chrome.alarms.create(`${RESTORE_ALARM}:${step}`, { delayInMinutes: minutes });
}

function stopRestoreAlarm() {
  for (let step = 0; step < RESTORE_LADDER.length; step++) {
    chrome.alarms.clear(`${RESTORE_ALARM}:${step}`);
  }
}

/** Whether an agent may read this tab: the server is up and the user granted the tab */
const isObserving = tabId => status === 'open' && hasGrant(tabId);
const getObservedTab = src => {
  const tabId = src?.tab?.id;
  if (!isObserving(tabId)) throw new Error('Tab is not authorized for MCP');
  return tabId;
};

const getState = () => ({
  status,
  pending: pending && { port: pending.port },
  port: current?.port,
});
/** Pushes the state to the settings page instead of it polling the background */
const notifyState = () => broadcast('McpState', getState());

addOwnCommands({
  McpGetState: getState,
  McpApprove() {
    if (!pending) return;
    connect(pending);
    pending = null;
  },
  McpReject() {
    pending = null;
  },
  McpDisconnect() {
    client?.close();
    client = current = null;
    status = 'idle';
    forgetConnection();
    dropGrants();
    clearObserved();
    clearExecution();
  },
  /** Open tabs and whether the agent may act on them, for the settings page */
  async McpGetTabs() {
    await loadGrants(); // a page allowed in an earlier session counts before this one reads it
    const tabs = await browser.tabs.query({});
    return tabs
    .filter(tab => injectableRe.test(getTabUrl(tab)))
    .map(({ id, title, url }) => ({
      tabId: id,
      title: title || '',
      url: url || '',
      // A tick the user set in an earlier session still counts: the permission is the page's,
      // and losing it on every restart made the agent start from nothing each time
      granted: hasGrant(id) || grantedUrl(url),
      capturing: isCapturing(id),
    }));
  },
  /** Only possible while an agent is connected, a grant is useless without one */
  McpGrantTab(tabId) {
    if (status !== 'open') return false;
    // The session grant goes in at once: the settings page and the first document of the tab
    // count on it being there when this call returns. The URL that makes it survive a restart is
    // looked up in the background, where waiting costs nothing.
    grantTab(tabId);
    rememberGrantUrl(tabId);
    return true;
  },
  McpRevokeTab(tabId) {
    revokeTab(tabId);
    rememberGrantUrl(tabId, true);
    dropTab(tabId);
    dropExecutionTab(tabId);
  },
});

/**
 * Grants the open tabs whose page the user allowed earlier. Runs when a connection is attempted,
 * so capture and calls work from the first document rather than from the first `tabs_list`.
 */
async function adoptGrantedTabs() {
  try {
    await loadGrants();
    const allowed = listGrantedUrls();
    if (!allowed.length) return;
    for (const tab of await browser.tabs.query({})) {
      const url = getTabUrl(tab);
      if (allowed.includes(url)) grantTab(tab.id, url);
    }
  } catch {
    // A browser that refuses the query leaves the job to `tabs_list`
  }
}

/**
 * Forgets every session grant, since no agent can act on those tabs anymore. The pages the user
 * ticked in the settings page stay allowed: that is their decision, not this connection's.
 */
function dropGrants() {
  for (const tabId of listGrants()) {
    revokeTab(tabId);
    dropTab(tabId);
    dropExecutionTab(tabId);
  }
}

tabsOnRemoved.addListener((tabId) => {
  revokeTab(tabId);
  dropTab(tabId);
  dropExecutionTab(tabId);
});

/** Script calls, results and logs forwarded by authorized content scripts. */
addPublicCommands({
  McpRestoreDocument({ sessionId, pageId, scripts }, src) {
    const tabId = getObservedTab(src);
    if (src.documentLifecycle && src.documentLifecycle !== 'active') {
      throw new Error('Only an active document can restore its MCP channel');
    }
    if (Array.isArray(scripts)) {
      scripts = scripts.filter(s => {
        const script = getScriptById(s?.id);
        return script && !script.config.removed && script.config.enabled;
      });
    }
    return { token: restoreDocument(tabId, src.frameId || 0, { sessionId, pageId, scripts }) };
  },
  McpRegister({ id, token, handlers }, src) {
    const tabId = getObservedTab(src);
    getAliveScript(id);
    return registerHandlers(tabId, src.frameId || 0, token, id, handlers);
  },
  McpUnregister({ id, token, names }, src) {
    return unregisterHandlers(getObservedTab(src), src.frameId || 0, token, id, names);
  },
  McpReport(data, src) {
    const tabId = getObservedTab(src);
    getAliveScript(data.id);
    return addReport(tabId, src.frameId || 0, data.token, data);
  },
  McpReturn(data, src) {
    const tabId = getObservedTab(src);
    getAliveScript(data.id);
    return settleCall(tabId, src.frameId || 0, data.token, data);
  },
  ScriptLog({ entries, dropped }, src) {
    const tabId = src?.tab?.id;
    if (tabId == null || !entries?.length && !dropped) return;
    if (!isObserving(tabId)) return;
    // A script whose body threw reports it as a log entry, and that entry is also the record of
    // the failure: `Run` was sent before the body ran, so nothing else would move the status.
    for (const entry of entries) {
      if (entry.text?.startsWith(SCRIPT_FAILED)) {
        markFailed(tabId, src[kFrameId] || 0, entry.scriptId, entry.text.slice(SCRIPT_FAILED.length));
      }
    }
    addLogs(tabId, entries, dropped);
  },
});

/** Called when the user navigates to the connect URL. */
export function requestMcpConnection(url) {
  const params = new URL(url).searchParams;
  const port = +params.get('port');
  const token = params.get('token');
  if (!(port > 0 && port < 65536) || !token) return false;
  pending = { port, token };
  notifyState();
  return true;
}

export function openMcpAuthorization(tabId) {
  return browser.tabs.update(tabId, { url: `${extensionOptionsPage}#settings/mcp` });
}

function connect({ port, token }) {
  client?.close();
  current = { port };
  // Remembered before the attempt: a bridge that is briefly down should still be retried later.
  rememberConnection({ port, token });
  // The pages the user allowed in an earlier session become granted again the moment the agent is
  // back: a restart must not turn one approval into a question the agent has to ask over and over.
  adoptGrantedTabs();
  client = createClient({
    host: HOST,
    port,
    token,
    info: { name: 'Violentmonkey', version: __.VM_VER },
  });
  registerTools(client);
  client.on('status', (s) => {
    status = s;
    // Nothing left to retry once a bridge answers, whichever way the pairing was started.
    if (s === 'open') stopRestoreAlarm();
    notifyState();
    // Observe pages from the moment a connection is attempted so a blip doesn't lose data
    setActive(s === 'open' || s === 'connecting');
    if (s === 'closed') {
      dropGrants();
      clearObserved();
      clearExecution();
    }
  });
  client.connect();
}

/**
 * Connects to the bridge an earlier session approved. The token is remembered on the extension's
 * own disk, so the browser restarting does not turn into another confirmation prompt.
 *
 * One round is a few immediate attempts: the service worker can wake before the bridge of this
 * browser is listening. When even those fail, the round leaves an alarm behind, so the worker
 * wakes up later (the browser, not the worker, owns the clock here) and runs another round.
 * @param {number} [ladderStep] - which delay of `RESTORE_LADDER` to use for the next round.
 */
async function restoreSavedConnection(ladderStep = 0) {
  if (restoreTried) return;
  restoreTried = true;
  const saved = await readSavedConnection();
  if (!saved) return stopRestoreAlarm();
  /* An approval on screen is the user's decision to make, and a bridge that already answers must
   * not be replaced by a remembered one. A `closed` or `connecting` status is exactly the case a
   * round is for: the previous attempts failed and only a new socket can tell whether it is up. */
  if (pending || status === 'open') return;
  /* Each attempt closes the previous client and opens a new socket, so a failure really is
   * followed by another try instead of the client's own backlog of one socket. */
  for (let attempt = 0; attempt < RESTORE_ATTEMPTS && status !== 'open'; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, RESTORE_INTERVAL));
    if (status !== 'open') connect(saved);
  }
  if (status === 'open') stopRestoreAlarm();
  else scheduleRestoreAlarm(ladderStep);
}

/**
 * A worker that woke later than the bridge needs a fresh round: the one it ran at import was
 * spent long before the browser was ready to talk. The ladder starts over, since this is a
 * different moment of the same day and not a failed attempt.
 */
function dueToWakeUp() {
  restoreTried = false;
  restoreSavedConnection();
}

chrome.runtime.onStartup.addListener(dueToWakeUp);
chrome.runtime.onInstalled.addListener(dueToWakeUp);
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (!name.startsWith(RESTORE_ALARM)) return;
  // The name of the alarm we woke from says how far the ladder has climbed.
  const step = +name.slice(RESTORE_ALARM.length + 1) || 0;
  restoreTried = false;
  restoreSavedConnection(step + 1);
});

restoreSavedConnection().catch(() => {});

function getAliveScript(id) {
  const script = getScriptById(id);
  if (!script || script.config.removed) {
    throw new ToolCallError(ErrorCode.NotFound, `Script ${id} not found`);
  }
  return script;
}

function toSummary({ props, meta, config }) {
  return {
    id: props.id,
    name: meta.name,
    namespace: meta.namespace || undefined,
    version: meta.version || undefined,
    enabled: !!config.enabled,
    matches: meta.match || [],
  };
}

function registerTools(c) {
  // Convert validation failures into protocol errors while keeping script failures
  // as structured execution results (with a callId the caller can query).
  const handleExecution = (name, fn) => c.handle(name, async (params) => {
    await getGrantedTab(params.tabId);
    try { return await fn(params); } catch (e) {
      throw new ToolCallError(e.code || ErrorCode.Internal, e.message || String(e));
    }
  });
  handleExecution('script_handlers', ({ tabId }) => getHandlers(tabId));
  handleExecution('script_results', ({ tabId, ...opts }) => getResults(tabId, opts));
  handleExecution('script_call', async ({ tabId, wait = true, ...opts }) => {
    const script = getAliveScript(opts.scriptId);
    if (!script.config.enabled) throw new ToolCallError(ErrorCode.Denied, 'Script is disabled');
    if (typeof wait !== 'boolean') throw new ToolCallError(ErrorCode.InvalidParams, 'wait must be boolean');
    const call = beginCall(tabId, opts);
    if (call.isNew) {
      // With wait=false nothing else may keep the worker alive until the call settles.
      if (__.MV3) keepAlive(call.promise);
      // Do not await transport delivery: the call timeout also covers a missing receiver.
      Promise.resolve().then(() => browser.tabs.sendMessage(tabId, { cmd: 'McpCall', data: call.message }, {
        frameId: call.result.frameId,
      })).then((accepted) => {
        if (!accepted) failCall(tabId, call.result.callId, 'Script document is no longer available');
      }, e => failCall(tabId, call.result.callId, e.message || e));
    }
    return { result: wait ? await call.promise : call.result };
  });
  c.handle('scripts_list', ({ query }) => {
    const q = query?.toLocaleLowerCase();
    return {
      scripts: getScripts()
      .filter(s => !q || (s.custom.name || s.meta.name || '').toLocaleLowerCase().includes(q))
      .map(toSummary),
    };
  });

  c.handle('scripts_get', async ({ id }) => {
    const script = getAliveScript(id);
    return { script: { ...toSummary(script), code: await storage[S_CODE].getOne(id) } };
  });

  c.handle('scripts_write', async ({ code, id, enabled }) => {
    if (id) getAliveScript(id);
    let result;
    try {
      result = await parseScript({
        code,
        id,
        message: '',
        bumpDate: true,
        ...enabled != null && { config: { enabled: enabled ? 1 : 0 } },
      });
    } catch (e) {
      throw new ToolCallError(ErrorCode.InvalidParams, String(e?.message || e));
    }
    return {
      script: toSummary(getScriptById(result.where.id)),
      created: !!result.isNew,
    };
  });

  c.handle('scripts_set_enabled', async ({ id, enabled }) => {
    const script = getAliveScript(id);
    await updateScriptInfo(id, {
      config: { enabled: enabled ? 1 : 0 },
      props: { lastModified: Date.now() },
    });
    return { script: toSummary(script) };
  });

  c.handle('scripts_delete', async ({ id }) => {
    getAliveScript(id);
    await markRemoved(id);
    await removeScripts([id]);
    return { id };
  });

  c.handle('tabs_list', async () => {
    // The saved list is read from storage, so the answer must not race the read: a tab whose page
    // the user allowed before would otherwise look ungranted until some later call warmed it up.
    await loadGrants();
    const tabs = [];
    // A page the user allowed in an earlier session answers here too, without asking again: the
    // grant is the URL's, and the open tab of that URL inherits it for this session.
    const allowed = listGrantedUrls();
    if (allowed.length) {
      for (const tab of await browser.tabs.query({})) {
        const url = getTabUrl(tab);
        if (allowed.includes(url)) {
          grantTab(tab.id, url);
          tabs.push({ tabId: tab.id, url, title: tab.title || '' });
        }
      }
    }
    for (const tabId of listGrants()) {
      if (tabs.some(t => t.tabId === tabId)) continue;
      const tab = await getTab(tabId);
      if (tab) tabs.push({ tabId, url: getTabUrl(tab), title: tab.title || '' });
      else revokeTab(tabId); // the tab is gone, its session grant died with it
    }
    return { tabs };
  });

  c.handle('tab_scripts', async ({ tabId }) => {
    const tab = await getGrantedTab(tabId);
    const { loadId, url, scripts } = getTabScripts(tabId);
    return { url: url || getTabUrl(tab), loadId, scripts: scripts.map(toTabScript) };
  });

  c.handle('tab_reload', async ({ tabId }) => {
    const tab = await getGrantedTab(tabId);
    // Reserve the id of the document this reload will create, before it exists
    const loadId = reserveLoad(tabId);
    await browser.tabs.reload(tabId);
    return { tabId, url: getTabUrl(tab), loadId };
  });

  c.handle('script_logs', async ({ tabId, ...opts }) => {
    await requireGrant(tabId);
    return getLogs(tabId, opts);
  });

  c.handle('scripts_test_match', ({ code, url }) => {
    try {
      new URL(url);
    } catch {
      throw new ToolCallError(ErrorCode.InvalidParams, `Invalid URL: ${url}`);
    }
    const meta = parseMeta(code);
    if (!meta) {
      throw new ToolCallError(ErrorCode.InvalidParams,
        `${i18n('msgInvalidScript')}\n${i18n('labelNoName')}`);
    }
    return testScriptDetailed(url, { meta, custom: getDefaultCustom() });
  });
}

/** @returns {Promise<chrome.tabs.Tab>} */
async function getTab(tabId) {
  return browser.tabs.get(tabId).catch(() => null);
}

/**
 * The open tab with this id, taken from the list of tabs.
 *
 * `tabs.get` is the obvious call, but a host may answer it without the URL of the page (WebView2
 * does), and a grant is remembered by that URL. The list carries it, so the list is what is used
 * wherever the page matters.
 * @returns {Promise<?chrome.tabs.Tab>}
 */
async function findTab(tabId) {
  try {
    const tabs = await browser.tabs.query({});
    return tabs.find(tab => tab.id === tabId) || null;
  } catch {
    return null;
  }
}

/**
 * Remembers (or forgets) the page a grant belongs to, so it outlives the browser session.
 * @param {number} tabId
 * @param {boolean} [revoke] drop the durable grant instead of adding it
 */
async function rememberGrantUrl(tabId, revoke) {
  const tab = await findTab(tabId);
  const url = tab && getTabUrl(tab); // no tab list, no URL: the grant stays session-only
  if (revoke) revokeTab(tabId, url);
  else grantTab(tabId, url);
}

/**
 * Whether the agent may act on this tab, waking a durable grant if the page is one the user
 * allowed before. A call that arrives before the agent listed its tabs must not be refused just
 * because the session set was rebuilt by a browser restart.
 * @throws {ToolCallError} when the page was never allowed
 */
async function requireGrant(tabId) {
  if (hasGrant(tabId)) return;
  const tab = await findTab(tabId);
  const url = tab && getTabUrl(tab);
  if (url && grantedUrl(url)) {
    grantTab(tabId, url);
    return;
  }
  throw new ToolCallError(ErrorCode.Denied, `Tab ${tabId} is not granted to the agent`);
}

async function getGrantedTab(tabId) {
  await requireGrant(tabId);
  const tab = await getTab(tabId);
  if (!tab) throw new ToolCallError(ErrorCode.NotFound, `Tab ${tabId} not found`);
  return tab;
}

/** Fills in what the injection record doesn't know, e.g. for a script that ran unrecorded */
function toTabScript(record) {
  let { name, version, runAt } = record;
  if (!name || !runAt) {
    const script = getScriptById(record.id);
    name ||= script?.meta.name;
    version ||= script?.meta.version;
    runAt ||= script && getScriptRunAt(script);
  }
  const { id, frameId, error, codeHash } = record;
  return {
    id,
    name: name || '',
    version: version || undefined,
    runAt: runAt ? `document-${runAt}` : '',
    frameId,
    status: record.status,
    ...error && { error },
    ...codeHash && { codeHash },
  };
}

async function markRemoved(id) {
  await updateScriptInfo(id, { config: { removed: 1 }, props: { lastModified: Date.now() } });
  const i = aliveScripts.findIndex(s => s.props.id === id);
  if (i >= 0) removedScripts.push(...aliveScripts.splice(i, 1));
}
