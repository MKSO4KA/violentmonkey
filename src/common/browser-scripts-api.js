import { i18n } from '@/common/util';

export const INJECTED_DATA_ID = '1000';
export const INJECTED_API_ID = '1001';
/**
 * Where this browser keeps the page with the extension's own settings.
 *
 * A WebView2 host (Edge's engine, `Edg/` in the user agent, or `chrome.webview` in a page) never
 * loads `chrome://extensions`, so the panel would offer a link that goes nowhere; its own
 * extensions page is the place a user can look at.
 */
export const extensionDetailsUrl = !__.MV3 ? ''
  : typeof chrome.webview === 'object' || /\bEdg\/\d/.test(navigator.userAgent)
    ? 'litebrowser://extensions'
    : `chrome://extensions/?id=${chrome.runtime.id}`;

/**
 * Chrome exposes `chrome.userScripts` only after the user turns on "Allow User Scripts" for this
 * extension in `chrome://extensions`. A WebView2 host has no such UI (its extensions page does not
 * load), so everything that `chrome.scripting` can do goes through it, and only the inline-code
 * paths stay behind `userScripts`.
 */
export const userScriptsAPI = __.MV3 ? chrome.userScripts : null;
/**
 * Whether a script's code can still be pushed into a document's content realm as a string.
 *
 * The object is there as soon as the manifest asks for `userScripts`, but every call throws until
 * the user turns on "Allow User Scripts", so `!!userScriptsAPI` answers the wrong question. This
 * starts out `false` on MV3 (MV2 has `tabs.executeScript` and needs no such API) and is only turned
 * on once {@link probeUserScripts} has seen the API answer.
 */
export let canInjectContentAPI = !__.MV3;

/**
 * Whether the host gave the document an isolated world of its own (`lb-realm`), where a content
 * script's code string can be evaluated even though the extension's own world has a CSP.
 *
 * Only the content script can see that world, so it reports what it found with `GetInjected` and
 * `InjectionFeedback`, and only the triage those two run is affected. This is deliberately apart
 * from `canInjectContentAPI`: `registerScriptData` must keep asking the latter, where an early
 * return is what stops it from calling `userScriptsAPI.register` when there is no such API.
 */
export let canInjectContentRealm = false;

/** @param {boolean} val - what the reporting content script saw in its document */
export const setContentRealm = val => (canInjectContentRealm = !!val);

/** The injector content script: `injected-web.js` sets up the realm bridge, `injected.js` starts
 * injection and runs the content-realm part. Both run in the same isolated world, after which the
 * page realm is set up from a script element. */
const INJECTOR_FILES = {
  id: INJECTED_API_ID,
  runAt: 'document_start',
  allFrames: true,
  matches: ['<all_urls>'],
  // `scripting.registerContentScripts` takes plain file paths.
  js: ['injected-web.js', 'injected.js'],
};
/**
 * The same injector for `chrome.userScripts.register`, which takes `{ file }` objects instead of the
 * plain paths `chrome.scripting` wants. Each API rejects the other's shape outright, so the two
 * configurations cannot be one object.
 */
const INJECTOR_USER_SCRIPTS = {
  ...INJECTOR_FILES,
  js: INJECTOR_FILES.js.map(file => ({ file })),
};
/** The CSP used for the user script world in Chrome, which needs `unsafe-eval` to run code. */
const INJECTED_WORLD_CSP = "script-src 'self' 'unsafe-inline' 'unsafe-eval';"
  + "style-src * 'unsafe-inline' data: blob:";

/**
 * Runs in the target tab's own isolated world and relays `code` to the page bridge the host
 * installs. `ExecuteScript` on the host side is not subject to the page's CSP, which is what makes
 * this the one way left to run a code string without `chrome.userScripts`.
 *
 * Serialized by the browser through `toString()`, so it must not refer to anything outside itself.
 * @param {string} code
 * @return {Promise<*>}
 */
function relayToPage(code) {
  return new Promise((resolve, reject) => {
    let bridged = false;
    const onPong = () => { bridged = true; };
    window.addEventListener('lb-host-eval-pong', onPong, true);
    window.dispatchEvent(new CustomEvent('lb-host-eval-ping'));
    window.removeEventListener('lb-host-eval-pong', onPong, true);
    if (!bridged) {
      reject(new Error('The browser host did not install the page bridge'));
      return;
    }
    const token = 'r' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const timer = setTimeout(() => stop(null), 5000);
    const stop = value => {
      clearTimeout(timer);
      window.removeEventListener('lb-host-eval-done', onDone, true);
      resolve(value);
    };
    const onDone = evt => {
      const detail = evt && evt.detail;
      if (detail && detail.token === token) stop(detail.value === undefined ? null : detail.value);
    };
    window.addEventListener('lb-host-eval-done', onDone, true);
    window.dispatchEvent(new CustomEvent('lb-host-eval', {
      detail: { token, code },
    }));
  });
}

export const executeScript = !__.MV3
  ? async (tabId, code, runAt, frameId) => (await browser.tabs.executeScript(tabId, {
    code,
    frameId,
    [RUN_AT]: runAt,
  }))[0]
  : async (tabId, code, runAt, frameId) => {
    // The API object is not proof that a code string can be compiled: ask the probe, which is one
    // cached call for the worker's whole life.
    if (await probeUserScripts()) {
      return (await userScriptsAPI.execute({
        js: [{ code }],
        injectImmediately: runAt === 'document_start' || !!runAt,
        target: { tabId, frameIds: frameId == null ? undefined : [frameId] },
      }))[0].result;
    }
    // Without `userScripts` the code cannot be compiled in the isolated world at all, so it goes to
    // the page realm through the host's bridge instead, and the value it evaluates to comes back.
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: frameId == null ? undefined : [frameId] },
      func: relayToPage,
      args: [code],
    });
    return injected?.result;
  };

/**
 * Whether `chrome.userScripts` really works, not merely whether the object is defined.
 *
 * `getScripts` is the cheapest call that fails on exactly the state the user controls ("Allow User
 * Scripts"), so an answered call is the only proof that a code string can be registered and run.
 * One cached answer serves the worker's whole life; only an install asks again.
 * @return {Promise<boolean>}
 */
let userScriptsProbe;
const probeUserScripts = () => {
  if (!userScriptsProbe) {
    userScriptsProbe = (async () => {
      if (!__.MV3) return false;
      const api = userScriptsAPI;
      if (!api?.getScripts) return false;
      let works = false;
      try {
        await api.getScripts({ ids: [INJECTED_API_ID] });
        works = true;
      } catch (err) {
        console.warn('chrome.userScripts is present but not usable:', err?.message || err);
      }
      canInjectContentAPI = works;
      return works;
    })();
  }
  return userScriptsProbe;
};

/** What to tell the user when the toggle is the only thing left that can make injection work. */
const userScriptsHint = () => (
  +navigator.userAgent.match(/chrom\D+(\d{3,})/i)?.[1] >= 138
    ? i18n('userScriptsPermissionNote')
    : i18n('userScriptsPermissionNoteOld')
);

/**
 * Registers the injector, which every page needs before a script can be injected.
 * Nothing to do for MV2: its content scripts are declared in the manifest.
 * @return {Promise<string | void>} an error message when the injector could not be registered
 */
export const registerInjector = async (isInstall) => {
  if (!__.MV3) return;
  // An install can follow the user turning the toggle on, so that answer is the one worth re-asking.
  if (isInstall) userScriptsProbe = null;
  const userScriptsWorks = await probeUserScripts();
  let userScriptsError;
  if (userScriptsWorks) {
    try {
      await registerInjectorInUserScripts(isInstall);
      return;
    } catch (err) {
      // The API answered the probe and then refused the injector: the other path is still worth a try.
      userScriptsError = err;
    }
  }
  try {
    await registerInjectorInScripting(isInstall);
  } catch (err) {
    // Each path reports its own failure: a `chrome.scripting` error must not be dressed up as the
    // toggle hint, which would send the user looking for a setting that has nothing to do with it.
    if (isInstall) console.error(userScriptsError, err);
    if (!chrome.scripting?.registerContentScripts) {
      // Nothing else can inject anything, so the toggle is the one thing the user can fix.
      return userScriptsHint();
    }
    return err;
  }
};

async function registerInjectorInUserScripts(isInstall) {
  const api = userScriptsAPI;
  if (!api) throw new Error('chrome.userScripts is not available');
  if (isInstall
    || !(await api.getScripts({ ids: [INJECTED_API_ID] }))[0]?.js[0].file
  ) await Promise.all([
    api.configureWorld({
      csp: INJECTED_WORLD_CSP,
      messaging: true,
    }),
    api.unregister().then(() => api.register([INJECTOR_USER_SCRIPTS])),
  ]);
}

/**
 * The same injector through `chrome.scripting`, which needs no per-extension permission toggle.
 * `registerContentScripts` runs the files in the ordinary isolated world, which is exactly where
 * the MV2 build runs them, so the injected bundles behave the same way.
 */
async function registerInjectorInScripting(isInstall) {
  const api = chrome.scripting;
  if (!api?.registerContentScripts) {
    throw new Error('chrome.scripting.registerContentScripts is not available');
  }
  const [registered] = await api.getRegisteredContentScripts({ ids: [INJECTOR_FILES.id] });
  if (registered) return;
  try {
    await api.registerContentScripts([{ ...INJECTOR_FILES, persistAcrossSessions: true }]);
  } catch (err) {
    // A service worker can start twice in a row, and the loser of that race is harmless.
    if (isInstall || !/Duplicate script ID/.test(err.message)) throw err;
  }
}
