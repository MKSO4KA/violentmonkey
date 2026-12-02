/**
 * A cached script is shared by every document that starts within its lifetime, while the realm a
 * script runs in is decided per document. These tests pin that split down: the triage may rewrite
 * `@inject-into` and `code` on the copy that travels with an injection, but the cache must keep the
 * script's own `@inject-into`, or one document without a realm would turn a content script into a
 * page script for every following document in the cache window.
 *
 * The background utility that does this is reached through almost the whole background (it imports
 * the database, the icons and the popup tracker), so everything that is not under test is mocked
 * here; only `preinject-prepare` itself and a real cache are loaded.
 */

import {
  CONTENT, INJECT_INTO, PAGE, RUN_AT, SCRIPTS,
} from '@/common/safe-globals-shared';

jest.mock('@/common', () => ({
  getScriptName: name => name,
  getScriptPrettyUrl: name => name,
  getUniqId: () => 'uniq',
  // `storage.js` builds its areas through these hooks, and it is imported by the module under test.
  initHooks: () => ({ hook: () => {}, fire: () => {} }),
  leaseBlobUrl: () => 'blob:test',
}));

// The storage layer only contributes key prefixes here; mocking it keeps the test off the background
// database and the icons the real module pulls in.
jest.mock('@/background/utils/storage', () => ({
  S_CACHE: 'cache:',
  S_CODE: 'code:',
  S_REQUIRE: 'require:',
  S_SCRIPT_PRE: 'scr:',
  S_VALUE: 'value:',
}));

jest.mock('@/background/utils/db', () => ({
  getScriptsByURL: () => [],
  kTryVacuuming: 'kTryVacuuming',
}));

jest.mock('@/background/utils/dnr', () => ({
  registerDnrBlob: () => {},
  revokeBlobRules: () => {},
}));

jest.mock('@/background/utils/init', () => ({ inIncognitoContext: false }));

jest.mock('@/background/utils/ua', () => ({ ua: 'test' }));

jest.mock('@/background/utils/preinject-core', () => ({
  // A real cache with a realistic lifetime: the whole point is what survives in it between documents.
  cache: jest.requireActual('@/common/cache').default({ lifetime: 5 * 60e3 }),
  CSAPI_REG: 'csapi',
  contentScriptsAPI: null,
  downloadMode: 'native',
  expose: null,
  ffInject: false,
  injectContentRealm: () => {},
  injectInto: 'auto',
  isApplied: true,
  lastRegDuration: 0,
  lastRegTime: 0,
  makeXhrHeader: () => null,
  propsToClear: [],
  registerScriptData: () => {},
  xhrInject: false,
}));

const ID = 1;
const CODE = ['alert(1)'];

/**
 * Everything the modules under test key their objects by: most of these are symbols, and a symbol
 * from another registry is a different key, so they are taken from the same isolated modules the
 * module under test was loaded from.
 */
let C;
let cache;
let prepareScripts;
let triageRealms;
let S_SCRIPT_PRE;
let S_VALUE;

beforeAll(() => {
  // Outside MV3 a content script's code string is always compilable, and the page-realm branch this
  // test is about is never reached.
  global.__ = { ...global.__, MV3: true };
  jest.isolateModules(() => {
    C = require('@/common/consts');
    ({ cache } = require('@/background/utils/preinject-core'));
    ({ prepareScripts, triageRealms } = require('@/background/utils/preinject-prepare'));
    ({ S_SCRIPT_PRE, S_VALUE } = require('@/background/utils/storage'));
  });
});

/** Puts the script into the background cache the way `prepareScript()` would have. */
function seedCache() {
  const scr = {
    code: '',
    id: ID,
    key: { data: 'data-key' },
    meta: { name: 'content script' },
    [INJECT_INTO]: CONTENT,
    [C.META_STR]: ['// meta', 0, 4, 8],
    [RUN_AT]: 'start',
    [C.__CODE]: CODE,
    size: 1,
  };
  cache.put(S_SCRIPT_PRE + ID, scr);
  return scr;
}

/** What `prepare()` hands to `prepareScripts()`: a script that is not prepared yet, so the cache answers. */
function makeEnv() {
  return {
    [SCRIPTS]: [{ props: { id: ID } }],
    [S_VALUE]: { [ID]: null },
  };
}

describe('realm triage of a cached script', () => {
  beforeEach(() => {
    cache.destroy();
  });

  test('does not write the per-document decision into the cache', () => {
    const cached = seedCache();
    const scripts = prepareScripts(makeEnv());
    // The injection gets its own object: the cache is shared with the next documents.
    expect(scripts[0]).not.toBe(cached);
    expect(scripts[0][INJECT_INTO]).toBe(CONTENT);
    triageRealms(scripts, false, 1, 0);
    // This build cannot compile a content script's code string, so this document runs it in the page.
    expect(scripts[0][INJECT_INTO]).toBe(PAGE);
    // ...and the cache must still say `content`, or the next document would lose the realm.
    expect(cached[INJECT_INTO]).toBe(CONTENT);
    expect(cached.code).toBe('');
    expect(cached[C.META_STR][0]).toBe('// meta');
  });

  test('gives the next document the content realm again after a page-only document', () => {
    const cached = seedCache();
    triageRealms(prepareScripts(makeEnv()), false, 1, 0);
    const next = prepareScripts(makeEnv());
    expect(next[0][INJECT_INTO]).toBe(CONTENT);
    expect(cached[INJECT_INTO]).toBe(CONTENT);
  });
});
