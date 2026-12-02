/**
 * The injector goes through one of two APIs and each wants its own shape of `js`: `chrome.scripting`
 * takes plain file paths, `chrome.userScripts` takes `{ file }` objects. A browser can also define
 * `chrome.userScripts` and still refuse every call, which is the state "Allow User Scripts" controls,
 * so the object being there proves nothing.
 */
jest.mock('@/common/util', () => ({ i18n: key => key }));

const INJECTED_API_ID = '1001';
const FILES = ['injected-web.js', 'injected.js'];

function makeUserScripts({ registered = false, broken = false } = {}) {
  return {
    configureWorld: jest.fn(async () => {}),
    execute: jest.fn(async () => [{ result: 'ran' }]),
    getScripts: jest.fn(async () => {
      if (broken) throw new Error('userScripts is not available in this context');
      return registered ? [{ id: INJECTED_API_ID, js: [{ file: FILES[0] }] }] : [];
    }),
    register: jest.fn(async () => {}),
    unregister: jest.fn(async () => {}),
  };
}

function makeScripting({ registered = false, fail } = {}) {
  return {
    getRegisteredContentScripts: jest.fn(
      async () => (registered ? [{ id: INJECTED_API_ID }] : []),
    ),
    registerContentScripts: jest.fn(async () => {
      if (fail) throw new Error(fail);
    }),
  };
}

/**
 * Loads a fresh copy of the module: it reads `__.MV3` and `chrome.*` while it is evaluated, so a
 * cached copy would keep the previous test's browser.
 * @param {{userScripts?: object, scripting?: object}} apis
 */
function loadApi({ userScripts, scripting }) {
  global.__ = { ...global.__, MV3: true };
  global.chrome = {
    ...global.chrome,
    runtime: { ...global.chrome.runtime, id: 'test' },
    scripting,
    userScripts,
  };
  let api;
  jest.isolateModules(() => {
    api = require('@/common/browser-scripts-api');
  });
  return api;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('injector registration', () => {
  test('registers through chrome.userScripts with { file } objects when it answers', async () => {
    const userScripts = makeUserScripts();
    const scripting = makeScripting();
    const api = loadApi({ userScripts, scripting });
    expect(api.canInjectContentAPI).toBe(false);
    await api.registerInjector();
    expect(userScripts.configureWorld).toHaveBeenCalledTimes(1);
    expect(userScripts.register).toHaveBeenCalledWith([expect.objectContaining({
      id: INJECTED_API_ID,
      js: FILES.map(file => ({ file })),
    })]);
    expect(scripting.registerContentScripts).not.toHaveBeenCalled();
    // Only an API that answered may claim a code string can be compiled.
    expect(api.canInjectContentAPI).toBe(true);
  });

  test('falls back to chrome.scripting with plain paths when every userScripts call throws', async () => {
    const userScripts = makeUserScripts({ broken: true });
    const scripting = makeScripting();
    const api = loadApi({ userScripts, scripting });
    await expect(api.registerInjector()).resolves.toBeUndefined();
    expect(scripting.registerContentScripts).toHaveBeenCalledWith([expect.objectContaining({
      id: INJECTED_API_ID,
      js: FILES,
      persistAcrossSessions: true,
    })]);
    expect(userScripts.register).not.toHaveBeenCalled();
    expect(api.canInjectContentAPI).toBe(false);
  });

  test('uses chrome.scripting silently when chrome.userScripts is missing altogether', async () => {
    const scripting = makeScripting();
    const api = loadApi({ scripting });
    await expect(api.registerInjector()).resolves.toBeUndefined();
    expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1);
  });

  test('does not register a second time when the injector is already there', async () => {
    const scripting = makeScripting({ registered: true });
    const api = loadApi({ scripting });
    await api.registerInjector();
    expect(scripting.registerContentScripts).not.toHaveBeenCalled();
  });

  test('reports the toggle note only when neither path can inject anything', async () => {
    const api = loadApi({ userScripts: makeUserScripts({ broken: true }) });
    // The mocked `i18n` answers with the key, and jsdom's user agent is not a recent Chrome.
    await expect(api.registerInjector()).resolves.toBe('userScriptsPermissionNoteOld');
  });

  test('reports a real scripting failure as itself instead of the toggle note', async () => {
    const scripting = makeScripting({ fail: 'No permission for hosts' });
    const api = loadApi({ scripting });
    const err = await api.registerInjector();
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('No permission for hosts');
  });
});
