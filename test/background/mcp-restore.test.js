import { createClient } from '@violentmonkey/mcp-client';

jest.mock('@violentmonkey/mcp-client', () => ({
  createClient: jest.fn(),
  ErrorCode: { Denied: 403, NotFound: 404, InvalidParams: 400, Internal: 500 },
  ToolCallError: class extends Error {
    constructor(code, message) { super(message); this.code = code; }
  },
}), { virtual: true });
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
jest.mock('@/background/utils/db', () => ({ getScriptById: jest.fn(), parseScript: jest.fn() }));
jest.mock('@/background/utils/tabs', () => ({
  tabsOnRemoved: { addListener: jest.fn() },
  getTabUrl: tab => tab.url,
}));
jest.mock('@/background/utils/script', () => ({}));
jest.mock('@/background/utils/tester', () => ({}));

const SAVED = { port: 4321, token: 'saved' };
const ATTEMPTS = 10;
/** What a round of attempts takes: nine one-second waits between ten attempts. */
const ROUND_MS = 20000;

let clientOpens;
let alarmCreate;
let alarmClear;
let alarmListeners;
let startupListeners;

/**
 * One fresh worker: its module runs a restore round as it is imported. Both modules are taken
 * from the same registry, so the state read here is the state that worker reports.
 */
function importWorker() {
  let mcp;
  let commands;
  jest.isolateModules(() => {
    mcp = require('@/background/utils/mcp');
    ({ commands } = require('@/background/utils/init'));
  });
  return { mcp, commands };
}

function mockClient(fn) {
  createClient.mockReset().mockImplementation(() => {
    let onStatus;
    return {
      handle: () => {},
      on: (event, listener) => { onStatus = listener; },
      connect: () => onStatus(fn ? fn() : clientOpens ? 'open' : 'closed'),
      close: () => onStatus('closed'),
    };
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  clientOpens = false;
  alarmListeners = [];
  startupListeners = [];
  jest.spyOn(chrome.storage.local, 'get').mockResolvedValue({ mcp: SAVED });
  jest.spyOn(chrome.storage.local, 'set').mockResolvedValue();
  jest.spyOn(chrome.storage.local, 'remove').mockResolvedValue();
  alarmCreate = jest.spyOn(chrome.alarms, 'create').mockResolvedValue();
  alarmClear = jest.spyOn(chrome.alarms, 'clear').mockResolvedValue();
  chrome.alarms.onAlarm.addListener = fn => alarmListeners.push(fn);
  chrome.runtime.onStartup.addListener = fn => startupListeners.push(fn);
  mockClient();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('a worker start retries the saved pairing instead of making one attempt', async () => {
  const set = chrome.storage.local.set;
  importWorker();
  await jest.advanceTimersByTimeAsync(ROUND_MS);
  expect(createClient).toHaveBeenCalledTimes(ATTEMPTS);
  expect(createClient).toHaveBeenCalledWith(expect.objectContaining({ port: SAVED.port, token: SAVED.token }));
  // Every attempt writes the same single record through the same key.
  expect(set).toHaveBeenCalledWith({ mcp: SAVED });
  expect(set.mock.calls.every(([record]) => Object.keys(record).join() === 'mcp')).toBe(true);
});

test('a failed round leaves an alarm, and its wake-up finishes the pairing', async () => {
  const { commands } = importWorker();
  await jest.advanceTimersByTimeAsync(ROUND_MS);
  expect(commands.McpGetState().status).not.toBe('open');
  expect(alarmCreate).toHaveBeenCalledWith('mcp-restore:0', { delayInMinutes: 1 });
  expect(alarmListeners).toHaveLength(1);

  // The bridge of this browser came up a minute later.
  clientOpens = true;
  alarmListeners[0]({ name: 'mcp-restore:0' });
  await jest.advanceTimersByTimeAsync(1);
  expect(commands.McpGetState()).toMatchObject({ status: 'open', port: SAVED.port });
  expect(createClient).toHaveBeenCalledTimes(ATTEMPTS + 1);
  // Nothing is left to retry: the ladder stops as soon as a bridge answers.
  expect(alarmClear).toHaveBeenCalledWith('mcp-restore:0');
  expect(alarmCreate).toHaveBeenCalledTimes(1);
});

test('the ladder climbs and then gives up instead of waking the worker forever', async () => {
  const steps = [];
  alarmCreate.mockImplementation((name, { delayInMinutes }) => {
    steps.push([name, delayInMinutes]);
    return Promise.resolve();
  });
  importWorker();
  await jest.advanceTimersByTimeAsync(ROUND_MS);
  for (let step = 0; step < 5; step++) {
    alarmListeners[0]({ name: `mcp-restore:${step}` });
    await jest.advanceTimersByTimeAsync(ROUND_MS);
  }
  expect(steps).toEqual([
    ['mcp-restore:0', 1],
    ['mcp-restore:1', 5],
    ['mcp-restore:2', 15],
    ['mcp-restore:3', 60],
  ]);
});

test('a browser startup after the ladder gave up starts a fresh round', async () => {
  importWorker();
  await jest.advanceTimersByTimeAsync(ROUND_MS);
  expect(createClient).toHaveBeenCalledTimes(ATTEMPTS);
  expect(startupListeners).toHaveLength(1);
  startupListeners[0]();
  await jest.advanceTimersByTimeAsync(ROUND_MS);
  expect(createClient).toHaveBeenCalledTimes(ATTEMPTS * 2);
});

test('a worker with no saved pairing connects to nothing and retries nothing', async () => {
  chrome.storage.local.get.mockResolvedValue({});
  importWorker();
  await jest.advanceTimersByTimeAsync(ROUND_MS);
  expect(createClient).not.toHaveBeenCalled();
  expect(alarmCreate).not.toHaveBeenCalled();
});

test('an approval on screen is not replaced by the remembered pairing', async () => {
  mockClient(() => 'open');
  const { mcp } = importWorker();
  // The connect URL arrives before the worker gets to read the saved record.
  expect(mcp.requestMcpConnection('https://example.com/?port=9999&token=fresh')).toBe(true);
  await jest.advanceTimersByTimeAsync(ROUND_MS);
  expect(createClient).not.toHaveBeenCalledWith(expect.objectContaining({ token: SAVED.token }));
});

test('disconnecting clears the saved pairing and the ladder', async () => {
  const remove = chrome.storage.local.remove;
  const { commands } = importWorker();
  await jest.advanceTimersByTimeAsync(ROUND_MS);
  commands.McpDisconnect();
  expect(remove).toHaveBeenCalledWith('mcp');
  expect(alarmClear).toHaveBeenCalledWith('mcp-restore:0');
});
