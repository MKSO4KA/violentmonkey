import { createClient } from '@violentmonkey/mcp-client';
import browser from '@/common/browser';
import { keepAlive } from '@/common';
import { commands } from '@/background/utils/init';
import { getScriptById, parseScript } from '@/background/utils/db';
import { requestMcpConnection } from '@/background/utils/mcp';
import { startDocument } from '@/background/utils/mcp-execution';
import { recordScripts, startLoad } from '@/background/utils/mcp-observe';
import { RUN_AT } from '@/common/safe-globals-shared';
import { __CODE, SCRIPT_FAILED } from '@/common/consts';

jest.mock('@violentmonkey/mcp-client', () => ({
  createClient: jest.fn(),
  ErrorCode: { Denied: 403, NotFound: 404, InvalidParams: 400, Internal: 500 },
  ToolCallError: class extends Error {
    constructor(code, message) { super(message); this.code = code; }
  },
}), { virtual: true }); // upstream only exposes an ESM import condition
jest.mock('@/common', () => ({ ...jest.requireActual('@/common'), keepAlive: jest.fn() }));
jest.mock('@/background/utils/init', () => {
  const handlers = {};
  return {
    commands: handlers,
    addOwnCommands: obj => Object.assign(handlers, obj),
    addPublicCommands: obj => Object.assign(handlers, obj),
  };
});
jest.mock('@/background/utils/broadcast', () => jest.fn());
jest.mock('@/background/utils/db', () => ({
  getScriptById: jest.fn(id => ({ props: { id }, config: { enabled: 1 } })),
  parseScript: jest.fn(),
}));
jest.mock('@/background/utils/tabs', () => ({
  tabsOnRemoved: { addListener: jest.fn() },
  getTabUrl: tab => tab.url,
}));
jest.mock('@/background/utils/script', () => ({}));
jest.mock('@/background/utils/tester', () => ({}));

let tools;
let mcp;
let token;
const sender = { tab: { id: 7 }, frameId: 0 };
const sum = { name: 'sum', description: 'Echoes params', schema: '{"type":"object"}' };
const call = opts => tools.script_call({ tabId: 7, scriptId: 1, handler: 'sum', ...opts });

beforeEach(() => {
  tools = {};
  let onStatus;
  createClient.mockReturnValue({
    handle: (name, fn) => { tools[name] = fn; },
    on: (event, fn) => { onStatus = fn; },
    connect: () => onStatus('open'),
    close: () => onStatus('closed'),
  });
  // Tab 8 stands for a page the user never allowed, so it must be refused even though the granted
  // page below lives on the same site. Every other id is the allowed page.
  browser.tabs.get = jest.fn(async id => ({
    id,
    url: id === 8 ? 'https://example.com/not-allowed' : 'https://example.com/',
  }));
  // The background reads a tab's URL from the list, because a host may answer `tabs.get` without it
  browser.tabs.query = jest.fn(async () => [7, 8, 9].map(id => ({
    id,
    url: id === 8 ? 'https://example.com/not-allowed' : 'https://example.com/',
  })));
  browser.tabs.reload = jest.fn(async () => {});
  browser.tabs.sendMessage = jest.fn(async (tabId, { data: { id, token: t, args } }) => {
    commands.McpReturn({ id, callId: args.callId, token: t, json: JSON.stringify(args.params) }, sender);
    return true;
  });
  requestMcpConnection('https://example.com/?port=5678&token=test');
  commands.McpApprove();
  mcp = startDocument(7, 0);
  ({ token } = mcp);
  commands.McpRegister({ id: 1, token, handlers: [sum] }, sender);
});
afterEach(() => commands.McpDisconnect());

test('tool call dispatches to the named handler and returns the matching structured result', async () => {
  const { result } = await call({ params: { rows: [0, false] } });
  expect(result).toMatchObject({
    kind: 'call', status: 'completed', scriptId: 1, handler: 'sum', value: { rows: [0, false] },
  });
  expect(browser.tabs.sendMessage).toHaveBeenCalledWith(7, {
    cmd: 'McpCall',
    data: { id: 1, token, args: { callId: result.callId, handler: 'sum', params: { rows: [0, false] } } },
  }, { frameId: 0 });
  expect(await tools.script_results({ tabId: 7, callId: result.callId }))
  .toMatchObject({ entries: [result] });
  expect(await tools.script_handlers({ tabId: 7 })).toEqual({
    scripts: [{
      scriptId: 1,
      frameId: 0,
      handlers: [{ name: 'sum', description: 'Echoes params', inputSchema: { type: 'object' } }],
    }],
  });
});

test('reports and unregistering go through the authorized channel', async () => {
  const { result } = await call({});
  expect(commands.McpReport({ id: 1, token, callId: result.callId, json: '"later"' }, sender)).toBe(true);
  expect(commands.McpReport({ id: 1, token, json: '"event"' }, sender)).toBe(true);
  const { entries } = await tools.script_results({ tabId: 7, scriptId: 1 });
  expect(entries.map(e => [e.kind, e.callId, e.value])).toEqual([
    ['call', result.callId, null], ['report', result.callId, 'later'], ['report', undefined, 'event'],
  ]);
  commands.McpUnregister({ id: 1, token, names: ['sum'] }, sender);
  expect(await tools.script_handlers({ tabId: 7 })).toEqual({ scripts: [] });
  await expect(call({})).rejects.toMatchObject({ code: 404 });
});

test('wait=false returns immediately and repeated IDs do not dispatch again', async () => {
  browser.tabs.sendMessage.mockResolvedValue(true);
  const args = { callId: 'queued', wait: false };
  expect((await call(args)).result.status).toBe('pending');
  expect((await call(args)).result.status).toBe('pending');
  expect(browser.tabs.sendMessage).toHaveBeenCalledTimes(1);
  commands.McpReturn({ id: 1, token, callId: 'queued', json: 'false' }, sender);
  expect((await call({ ...args, wait: true })).result.value).toBe(false);
});

test('MV3 keeps the worker alive while a new call is pending', async () => {
  browser.tabs.sendMessage.mockResolvedValue(true);
  __.MV3 = true;
  try {
    await call({ callId: 'kept', wait: false });
    await call({ callId: 'kept', wait: false });
  } finally {
    delete __.MV3;
  }
  expect(keepAlive).toHaveBeenCalledTimes(1);
  expect(keepAlive).toHaveBeenCalledWith(expect.any(Promise));
});

test('a tab needs no permission while the bridge is open, and none exists after it closes', async () => {
  // Tab 8 is a page nobody ever approved: approving is not a thing anymore, so it answers too
  expect((await tools.script_results({ tabId: 8 })).entries).toEqual([]);
  expect((await tools.script_results({ tabId: 9 })).entries).toEqual([]);
  await call({});
  expect((await tools.script_results({ tabId: 7 })).entries).toHaveLength(1);

  // With the bridge closed there is no agent, so a call is refused instead of answered
  commands.McpDisconnect();
  await expect(tools.script_results({ tabId: 7 })).rejects.toMatchObject({ code: 403 });
  expect(() => commands.McpReport({ id: 1, token, json: '1' }, sender)).toThrow(/not connected/);
  expect(() => commands.McpRegister({ id: 1, token, handlers: [sum] }, sender)).toThrow(/not connected/);
});

test('the tab list is not a tool anymore', () => {
  // An agent reads tabs from the browser it drives (`list_tabs`), never from the extension
  expect(tools.tabs_list).toBeUndefined();
});

test("a call naming a page is resolved to the tab showing it", async () => {
  // The host numbers tabs its own way and knows only the page, so `tabUrl` is what it sends
  expect(await tools.tab_scripts({ tabUrl: 'https://example.com/not-allowed' }))
  .toMatchObject({ url: 'https://example.com/not-allowed' });
  expect((await tools.script_results({ tabUrl: 'https://example.com/' })).entries).toEqual([]);
  await expect(tools.script_results({ tabUrl: 'https://example.com/nowhere' }))
  .rejects.toMatchObject({ code: 404 });
  await expect(tools.script_results({})).rejects.toMatchObject({ code: 400 });
});

test('two tabs on the same page answer as the first of them', async () => {
  browser.tabs.query.mockResolvedValue([
    { id: 7, url: 'https://example.com/' },
    { id: 11, url: 'https://example.com/' },
  ]);
  const answer = await tools.tab_reload({ tabUrl: 'https://example.com/' });
  expect(browser.tabs.reload).toHaveBeenCalledWith(7);
  // Our own id is not echoed to a caller that speaks pages: it means nothing outside this browser
  expect(answer).toMatchObject({ url: 'https://example.com/', tabUrl: 'https://example.com/' });
  expect(answer).not.toHaveProperty('tabId');
  expect(await tools.tab_reload({ tabId: 11 })).toMatchObject({ tabId: 11 });
});

test('a script whose body threw stops looking like a running one', async () => {
  // The document was injected and the record was created; then the world reported the throw as a
  // log entry, which is the channel a document already has.
  startLoad(7, 'https://example.com/');
  recordScripts(7, 0, [{ id: 1, meta: { name: 'temp' }, [RUN_AT]: 'idle', [__CODE]: ['x'], code: '' }]);
  commands.ScriptLog({ entries: [{ scriptId: 1, text: `${SCRIPT_FAILED}boom` }] }, sender);
  const { scripts } = await tools.tab_scripts({ tabId: 7 });
  expect(scripts.find(s => s.id === 1)).toMatchObject({ status: 'failed', error: 'boom' });
  const { entries } = await tools.script_logs({ tabId: 7 });
  expect(entries.map(e => e.text)).toEqual(['the script failed: boom']);
});

test('delivery failures complete the call instead of hanging', async () => {
  browser.tabs.sendMessage.mockRejectedValue(new Error('Receiving end does not exist'));
  const { result } = await call({});
  expect(result).toMatchObject({ status: 'failed', error: 'Receiving end does not exist' });
});

test('restored pages can be called and cannot revive an inactive channel', async () => {
  const data = { sessionId: mcp.sessionId, pageId: mcp.pageId, scripts: [{ id: 1, handlers: [sum] }] };
  startDocument(7, 0);
  expect(() => commands.McpRestoreDocument(data, { ...sender, documentLifecycle: 'cached' }))
  .toThrow(/active document/);
  const restored = commands.McpRestoreDocument(data, { ...sender, documentLifecycle: 'active' });
  expect(restored.token).not.toBe(token);
  const { result } = await call({ params: 'restored' });
  expect(result).toMatchObject({ status: 'completed', value: 'restored' });
  expect(() => commands.McpReport({ id: 1, token, json: '0' }, sender)).toThrow(/different document/);

  // Closing the bridge takes the page's channel with it, and a new pairing starts from nothing
  commands.McpDisconnect();
  expect(() => commands.McpRestoreDocument(data, sender)).toThrow(/not connected/);
  requestMcpConnection('https://example.com/?port=5678&token=test');
  commands.McpApprove();
  startDocument(7, 0);
  expect(() => commands.McpRestoreDocument(data, sender)).toThrow(/authorization changed/);
});

test('restoration skips disabled/deleted handlers without blocking other scripts', async () => {
  startDocument(7, 0);
  getScriptById.mockReturnValueOnce({ config: { enabled: 1 } })
  .mockReturnValueOnce({ config: { enabled: 0 } })
  .mockReturnValueOnce({ config: { removed: 1 } })
  .mockReturnValueOnce(undefined);
  commands.McpRestoreDocument({
    sessionId: mcp.sessionId,
    pageId: mcp.pageId,
    scripts: [1, 2, 3, 4].map(id => ({ id, handlers: [sum] })),
  }, sender);
  expect((await tools.script_handlers({ tabId: 7 })).scripts.map(s => s.scriptId)).toEqual([1]);
});

test('scripts_write leaves reloading tabs to tab_reload', async () => {
  parseScript.mockResolvedValueOnce({ where: { id: 1 }, isNew: true });
  getScriptById.mockReturnValueOnce({ props: { id: 1 }, meta: { name: 'test' }, config: { enabled: 1 } });
  expect(await tools.scripts_write({ code: '// ==UserScript==' })).toMatchObject({ created: true });
  expect(parseScript.mock.calls[0][0]).not.toHaveProperty('reloadTab');
});

test('an approved connection is remembered on the extension disk and forgotten on disconnect', async () => {
  const set = jest.spyOn(chrome.storage.local, 'set');
  const remove = jest.spyOn(chrome.storage.local, 'remove');
  try {
    expect(requestMcpConnection('https://example.com/?port=4321&token=saved')).toBe(true);
    commands.McpApprove();
    expect(set).toHaveBeenCalledWith({ mcp: { port: 4321, token: 'saved' } });
    commands.McpDisconnect();
    expect(remove).toHaveBeenCalledWith('mcp');
  } finally {
    set.mockRestore();
    remove.mockRestore();
  }
});
