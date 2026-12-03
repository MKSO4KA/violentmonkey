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
  addReport, beginCall, clearExecution, dropExecutionTab, failCall, getHandlers, getResults,
  registerHandlers, restoreDocument, settleCall, unregisterHandlers,
} from './mcp-execution';
import {
  addLogs, clear as clearObserved, dropTab, getLogs, getScripts as getTabScripts,
  markFailed, reserveLoad, setActive,
} from './mcp-observe';
import { aliveScripts, getDefaultCustom, parseMeta, removedScripts } from './script';
import storage, { S_CODE } from './storage';
import { getTabUrl, tabsOnRemoved } from './tabs';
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

/**
 * The tab of a message coming from a content script. There is no per-tab permission to check: an
 * agent sees every tab of the browser as soon as the bridge answers. What is left is the bridge
 * itself, and a message that carries no tab at all.
 */
const getObservedTab = (src) => {
  if (status !== 'open') throw new Error('The MCP bridge is not connected');
  const tabId = src?.tab?.id;
  if (tabId == null) throw new Error('The message carries no tab');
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
    clearObserved();
    clearExecution();
  },
});

tabsOnRemoved.addListener((tabId) => {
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
    if (status !== 'open') return;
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
    // Resolved once here, so a tool that names a page works without knowing our tab ids
    const tab = await getCallTab(params);
    try { return await fn({ ...params, tabId: tab.id }); } catch (e) {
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

  c.handle('tab_scripts', async (params) => {
    const tab = await getCallTab(params);
    const { loadId, url, scripts } = getTabScripts(tab.id);
    return { url: url || getTabUrl(tab), loadId, scripts: scripts.map(toTabScript) };
  });

  c.handle('tab_reload', async ({ tabId, tabUrl }) => {
    const tab = await getCallTab({ tabId, tabUrl });
    // Reserve the id of the document this reload will create, before it exists
    const loadId = reserveLoad(tab.id);
    await browser.tabs.reload(tab.id);
    // The answer names the tab the caller named: our own ids mean nothing outside this browser,
    // and a host that numbers tabs its own way must not see them mixed in.
    return { url: getTabUrl(tab), loadId, ...tabUrl ? { tabUrl } : { tabId: tab.id } };
  });

  c.handle('script_logs', async (params) => {
    const tab = await getCallTab(params);
    // `getLogs` reads only the keys it knows, so the tab arguments may stay in the object
    return getLogs(tab.id, params);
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

/**
 * The open tab a predicate accepts, taken from the list of tabs.
 *
 * `tabs.get` is the obvious call, but a host may answer it without the URL of the page (WebView2
 * does), and the page is what a call names. The list carries it.
 * @returns {Promise<?chrome.tabs.Tab>}
 */
async function findTab(matches) {
  try {
    const tabs = await browser.tabs.query({});
    return tabs.find(matches) || null;
  } catch {
    return null;
  }
}

/**
 * The tab a tool call is about.
 *
 * The agent drives this extension through a host, and the host numbers tabs its own way:
 * LiteBrowser's `list_tabs` says 1, 2, 3, while the engine hands the extension ids like
 * 2087331115. The page is the only thing both sides agree on, so a call carries `tabUrl` and the
 * tab is looked up by that exact URL. `tabId` is still accepted for a client that knows the
 * extension's own ids, which is what a plain browser and the tests use.
 *
 * Two tabs showing the same page are the same page to us: the first match answers.
 * @returns {Promise<chrome.tabs.Tab>}
 * @throws {ToolCallError} when no open tab answers to that id or page
 */
async function getCallTab({ tabId, tabUrl } = {}) {
  // The only permission there is: an agent exists only while the bridge answers
  if (status !== 'open') throw new ToolCallError(ErrorCode.Denied, 'The MCP bridge is not connected');
  if (typeof tabUrl === 'string' && tabUrl) {
    const tab = await findTab(t => getTabUrl(t) === tabUrl);
    if (!tab) throw new ToolCallError(ErrorCode.NotFound, `No open tab shows ${tabUrl}`);
    return tab;
  }
  if (tabId != null) {
    const tab = await findTab(t => t.id === tabId);
    if (!tab) throw new ToolCallError(ErrorCode.NotFound, `Tab ${tabId} not found`);
    return tab;
  }
  throw new ToolCallError(ErrorCode.InvalidParams, 'A tabId or a tabUrl is required');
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
