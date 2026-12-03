/**
 * What a content-realm script is reported as: a script handed to the host's own world (`lb-realm`)
 * belongs to `CONTENT`, and one the world could not run must not stay "injecting": the background
 * gets a failure for it, while a world that stopped answering still sends the script to the page.
 */

const mockRealmEval = jest.fn();
const mockSendCmd = jest.fn();
const mockPost = jest.fn();
/** The world's own channel: what a content-realm bucket is delivered through. */
const mockRealmPost = jest.fn();
/** The page realm's channel: the page sandbox handshake installs one of its own over `bridge.post`. */
const mockPagePost = jest.fn();
/** Stands for `__CODE` of `@/common/consts`: the injected bundle gets it through `@/injected/util`. */
const mockCode = Symbol('code');

jest.mock('@/injected/host-eval', () => ({
  ...jest.requireActual('@/injected/host-eval'),
  hostEvalSupported: () => false,
  realmSupported: () => true,
  realmEval: code => mockRealmEval(code),
}));
jest.mock('@/injected/content/bridge', () => {
  const bridge = {
    addHandlers: () => {},
    grantless: {},
    ids: {},
    injectInto: 'content',
    onScripts: [],
    pathMaps: {},
    post: (...args) => mockPagePost(...args),
    setCache: () => ({}),
    setPathMaps: () => {},
    // A real `setPost` replaces the channel, which is exactly what the page handshake does.
    setPost: fn => { bridge.post = fn; },
  };
  return bridge;
});
jest.mock('@/injected/content/gm-api-content', () => ({ sendSetPopup: () => {} }));
jest.mock('@/injected/content/logs', () => ({ isLogCapture: () => false }));
jest.mock('@/injected/content/mcp', () => ({ restoreMcp: () => {} }));
jest.mock('@/injected/content/util', () => ({
  elemByTag: () => global.document.documentElement,
  makeElem: tag => global.document.createElement(tag),
  nextTask: () => Promise.resolve(),
  onElement: (tag, cb, arg) => Promise.resolve(cb(arg)),
  sendCmd: (...args) => mockSendCmd(...args),
}));
// The injected bundle's safe globals are shared with the real `src/injected/util`, which pulls the
// whole content bridge with it, so the few names `inject.js` uses from it are stubbed here.
jest.mock('@/injected/util', () => ({
  CONSOLE_METHODS: [],
  META_STR: 'metaStr',
  __CODE: mockCode,
  bindEvents: () => (...args) => mockRealmPost(...args),
  fireBridgeEvent: () => {},
}));

const READY_RE = /new CustomEvent\('([^']+)'\)/;
const CODE = 'the code';

/** @type {string[]} answers of the host's world, consumed in order */
let answers;
let injectScripts;
let bridge;

beforeEach(() => {
  answers = [];
  // The console keeps the details in a real browser; the test only cares about the reports.
  global.log = jest.fn();
  mockPost.mockReset();
  mockRealmEval.mockReset();
  mockRealmEval.mockImplementation(async (code) => {
    const ready = READY_RE.exec(code);
    // The install call of `injectRealmSandbox` is answered by firing the event it waits for.
    if (ready) window.dispatchEvent(new CustomEvent(ready[1]));
    return answers.length ? answers.shift() : null;
  });
  mockSendCmd.mockReset();
  mockSendCmd.mockImplementation(
    cmd => Promise.resolve(cmd === 'GetWrappedCode' ? CODE : undefined),
  );
  jest.isolateModules(() => {
    global.__.INIT_FUNC_NAME = 'vmInitTest';
    injectScripts = require('@/injected/content/inject').injectScripts;
    bridge = require('@/injected/content/bridge');
  });
});

function makeScript({ unwrap, id = 7 }) {
  return {
    code: CODE,
    displayName: `script ${id}`,
    gmi: {},
    id,
    [INJECT_INTO]: CONTENT,
    key: { data: `d${id}`, win: `w${id}` },
    meta: { grant: [], unwrap },
    metaStr: ['', 0, 4, 8, ''],
    [RUN_AT]: 'start',
  };
}

const injection = scripts => ({
  cache: {},
  info: { gmi: {} },
  [SCRIPTS]: scripts,
});

const markFailedCalls = () => mockSendCmd.mock.calls.filter(([cmd]) => cmd === 'MarkFailed');
const scriptDataCalls = () => mockRealmPost.mock.calls.filter(([cmd]) => cmd === 'ScriptData');

test('an unwrapped script run in the host realm reports a run in CONTENT', async () => {
  answers = [null, null]; // the install, then the script
  await injectScripts(injection([makeScript({ unwrap: true })]), { gmi: {} }, false);
  expect(mockRealmEval).toHaveBeenCalledTimes(2);
  expect(bridge.ids[7]).toBe(CONTENT);
  expect(markFailedCalls()).toEqual([]);
  expect(mockSendCmd).toHaveBeenCalledWith('Run', expect.objectContaining({ ids: [7] }));
});

test('a script that failed in the host realm is reported instead of looking "injecting"', async () => {
  const error = 'Unexpected token }';
  answers = [null, error];
  await injectScripts(injection([makeScript({ unwrap: false })]), { gmi: {} }, false);
  // A wrapped script never reached its setter, so nothing else would report this run.
  expect(bridge.ids[7]).toBe(CONTENT);
  expect(markFailedCalls()).toEqual([['MarkFailed', { id: 7, error }]]);
});

test('a world that stopped answering sends the script to the page and reports no failure', async () => {
  answers = [null, 'the isolated world did not answer'];
  await injectScripts(injection([makeScript({ unwrap: true })]), { gmi: {} }, false);
  expect(mockSendCmd).toHaveBeenCalledWith('GetWrappedCode', { id: 7 });
  expect(bridge.ids[7]).toBe(PAGE);
  expect(markFailedCalls()).toEqual([]);
});

test('a script the world was given but the host has no code for is reported as failed', async () => {
  answers = [null];
  mockSendCmd.mockImplementation(() => Promise.resolve(undefined));
  const script = makeScript({ unwrap: true });
  script.code = '';
  // The metablock text is already there, so triage needs no code to slice it out.
  script.metaStr = ['// ==UserScript==', 0, 4, 8, ''];
  await injectScripts(injection([script]), { gmi: {} }, false);
  expect(markFailedCalls()).toEqual([['MarkFailed', { id: 7, error: 'the host realm got no code' }]]);
  // Nothing ran, so nothing may be marked as run.
  expect(bridge.ids[7]).toBeUndefined();
});

test('the world is given the script data without its source, and the code afterwards', async () => {
  answers = [null, null]; // the install, then the script
  const chunks = ['/* the code */\n', 'run();'];
  const script = makeScript({ unwrap: false });
  script.code = chunks;
  script[mockCode] = chunks; // the same chunks, which the background keeps under a symbol
  await injectScripts(injection([script]), { gmi: {} }, false);
  // The world's own channel carries the realm by itself, so the call names no realm.
  const [[cmd, data]] = scriptDataCalls();
  expect(cmd).toBe('ScriptData');
  const [item] = data.items;
  // The world installs the setter of the script's key and builds the GM API wrapper from this item,
  // and keeps it for the rest of the document's life, so the source must not ride along with it.
  expect(item).not.toBe(script);
  expect('code' in item).toBe(false);
  expect(item[mockCode]).toBeUndefined();
  expect(item.id).toBe(7);
  expect(item.key).toEqual(script.key);
  // The code itself still reached the world, and the data was posted before it, so the setter of
  // the key is in place when the code assigns to it (a browser runs a content script the same way).
  expect(mockRealmEval.mock.calls[1]).toEqual([chunks.join('')]);
  expect(mockRealmPost.mock.invocationCallOrder[0])
    .toBeLessThan(mockRealmEval.mock.invocationCallOrder[1]);
  // Stripping made no hole in the content script: it kept its own copy of the source, so nothing
  // has to ask the background for it (`GetWrappedCode` stays a fast-path fallback).
  expect(mockSendCmd).not.toHaveBeenCalledWith('GetWrappedCode', expect.anything());
});

/**
 * The bug this guards: the relay was installed once, over whatever channel existed at that moment.
 * A page sandbox handshake then put a channel of its own over `bridge.post`, so every later content
 * script was delivered into the page world — where the setter for its key never fires, the script
 * silently does not run, and neither `Run` nor `ScriptLog` comes back (measured on the stand:
 * statuses stayed `pending` and the tab's log was empty).
 */
test('a page channel installed after the relay does not take the content messages', async () => {
  answers = [null, null, null, null, null];
  await injectScripts(injection([makeScript({ unwrap: false })]), { gmi: {} }, false);
  const before = scriptDataCalls().length;
  // What `handshaker` in `injectPageSandbox` does once the page realm answers.
  const pageChannel = jest.fn();
  bridge.setPost(pageChannel);
  await injectScripts(injection([makeScript({ unwrap: false, id: 8 })]), { gmi: {} }, false);
  const later = scriptDataCalls().slice(before);
  expect(later).toHaveLength(1);
  expect(later[0][1].items[0].id).toBe(8);
  // Nothing for a content script may travel to the page realm.
  expect(pageChannel.mock.calls.filter(([cmd]) => cmd === 'ScriptData')).toEqual([]);
});
