/**
 * A browser event as tests need it: listeners in registration order, and a way to fire them the way
 * the browser would. `addListener` returns nothing, `hasListener`/`removeListener` match on identity.
 */
function makeEvent() {
  const listeners = [];
  return {
    addListener: fn => listeners.push(fn),
    hasListener: fn => listeners.includes(fn),
    removeListener: fn => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    // Not part of any browser API, kept off the event's own shape so a module can't see it.
    __listeners: listeners,
  };
}

global.chrome =
global.browser = {
  storage: {
    local: {
      get() {
        return Promise.resolve({});
      },
      set() {
        return Promise.resolve();
      },
      remove() {
        return Promise.resolve();
      },
    },
    session: {
      get() {
        return Promise.resolve({});
      },
      set() {
        return Promise.resolve();
      },
      remove() {
        return Promise.resolve();
      },
    },
  },
  extension: {
    isAllowedFileSchemeAccess: () => false,
    getURL: path => path,
  },
  i18n: {
    getMessage: (key, ...args) => [key, ...args].join(' '),
  },
  runtime: {
    // Both message events exist in MV3; a module that wraps them at import time needs them here.
    onMessage: makeEvent(),
    onUserScriptMessage: makeEvent(),
    onConnect: makeEvent(),
    onStartup: makeEvent(),
    onInstalled: makeEvent(),
    onSuspend: makeEvent(),
    getURL: path => path,
    // `popup-tracker` reads the popup path out of the manifest at import time, and it is reached
    // from nearly every background module. The key is the same constant the module uses, not a
    // plain string, so it is taken from the constants instead of being guessed here.
    getManifest: () => {
      const { BROWSER_ACTION } = require('@/common/consts');
      return {
        icons: { 16: '' },
        options_ui: {},
        [BROWSER_ACTION]: { default_popup: 'popup.html' },
        manifest_version: 3,
      };
    },
    getPlatformInfo: async () => ({}),
    getBrowserInfo: async () => ({}),
    sendMessage() {
      return Promise.resolve();
    },
    lastError: null,
  },
  // Both are only created and cleared here; a test replaces them when the wake-up matters.
  alarms: {
    create() {
      return Promise.resolve();
    },
    clear() {
      return Promise.resolve();
    },
    getAll: () => Promise.resolve([]),
    onAlarm: makeEvent(),
  },
  tabs: {
    onRemoved: makeEvent(),
    onReplaced: makeEvent(),
    onUpdated: makeEvent(),
    onActivated: makeEvent(),
    onCreated: makeEvent(),
    get: () => Promise.resolve({}),
    query: () => Promise.resolve([]),
    create: () => Promise.resolve({}),
    update: () => Promise.resolve({}),
    remove: () => Promise.resolve(),
    reload: () => Promise.resolve(),
    sendMessage: () => Promise.resolve(),
    executeScript: () => Promise.resolve([]),
  },
  windows: {
    getAll: () => [{}],
    getCurrent: () => ({}),
    onFocusChanged: makeEvent(),
  },
  // `webRequest` listeners decide what a background test sees before a document exists. A test that
  // cares fires them itself; here they only have to exist.
  webRequest: {
    onBeforeRequest: makeEvent(),
    onBeforeSendHeaders: makeEvent(),
    onHeadersReceived: makeEvent(),
    onSendHeaders: makeEvent(),
    // The enum Android Chrome reports as missing, but Firefox and desktop Chrome have it.
    OnBeforeSendHeadersOptions: { EXTRA_HEADERS: 'extraHeaders' },
    OnHeadersReceivedOptions: { EXTRA_HEADERS: 'extraHeaders' },
  },
  notifications: {
    create: () => Promise.resolve(''),
    clear: () => Promise.resolve(),
    onClicked: makeEvent(),
    onClosed: makeEvent(),
  },
  permissions: {
    contains: () => Promise.resolve(false),
    request: () => Promise.resolve(false),
    onAdded: makeEvent(),
    onRemoved: makeEvent(),
  },
  cookies: {
    getAll: () => Promise.resolve([]),
    getAllCookieStores: () => Promise.resolve([{ id: '0', tabIds: [] }]),
    set: () => Promise.resolve(null),
    remove: () => Promise.resolve(null),
  },
  downloads: {
    download: () => Promise.resolve(0),
    search: () => Promise.resolve([]),
    cancel: () => Promise.resolve(),
    onChanged: makeEvent(),
  },
  // `publicSuffix` is deliberately absent: `@/common/tld` falls back to `tldts` when the API is
  // missing, and a stub that answers with an empty suffix breaks every `@include`/`@match` TLD test.
  // Placeholders for the two MV3 APIs `browser-scripts-api` inspects; a test replaces them.
  scripting: undefined,
  userScripts: undefined,
};
// A browser mock that runs without `webRequest` would make the background look like Android Chrome;
// the modules under test read these groups at import time, so they must be there.
global.chrome.version = 'test';
if (!window.Response) window.Response = { prototype: {} };
const domProps = Object.getOwnPropertyDescriptors(window);
for (const k of Object.keys(domProps)) {
  // Skipping ***Storage and native global methods
  if (k.endsWith('Storage') || /^[a-z]/.test(k) && (k in global)) {
    delete domProps[k];
  }
}
Object.defineProperties(global, domProps);
delete MessagePort.prototype.onmessage; // to avoid hanging
global.IS_FIREFOX = false;
global.PAGE_MODE_HANDSHAKE = 123;
global.VAULT_ID = false;
global.navigator.serviceWorker = {};
global.__ = {
  TEST: true,
};
Object.assign(URL, {
  blobCache: {},
  createObjectURL(blob) {
    const blobUrl = `blob:${Math.random()}`;
    URL.blobCache[blobUrl] = blob;
    return blobUrl;
  },
});
Object.assign(global, require('@/common/safe-globals-shared'));
Object.assign(global, require('@/common/safe-globals'));
Object.assign(global, require('@/injected/safe-globals'));
Object.assign(global, require('@/injected/content/safe-globals'));
Object.assign(global, require('@/injected/web/safe-globals'));

// src/injected/web/index.js assigns this undeclared global (declared by a webpack banner in builds);
// newer Node versions throw in strict mode without it.
global.VMInitInjection = undefined;
