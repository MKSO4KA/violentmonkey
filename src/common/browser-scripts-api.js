import { i18n } from '@/common/util';

export const INJECTED_DATA_ID = '1000';
export const INJECTED_API_ID = '1001';
export const extensionDetailsUrl = __.MV3 && `chrome://extensions/?id=${chrome.runtime.id}`;

/**
 * Chrome exposes `chrome.userScripts` only after the user turns on "Allow User Scripts" for this
 * extension in `chrome://extensions`. A WebView2 host has no such UI (its extensions page does not
 * load), so everything that `chrome.scripting` can do goes through it, and only the inline-code
 * paths stay behind `userScripts`.
 */
export const userScriptsAPI = __.MV3 ? chrome.userScripts : null;
/** Whether a script's code can still be pushed into a page's content realm as a string. */
export const canInjectContentAPI = !__.MV3 || !!userScriptsAPI;

/** The injector content script: `injected-web.js` sets up the realm bridge, `injected.js` starts
 * injection and runs the content-realm part. Both run in the same isolated world, after which the
 * page realm is set up from a script element. */
const INJECTOR = {
  id: INJECTED_API_ID,
  runAt: 'document_start',
  allFrames: true,
  matches: ['<all_urls>'],
  // `scripting.registerContentScripts` takes plain file paths; the `{ file }` objects belong to
  // `userScripts.register`, and handing them to the former is rejected outright.
  js: ['injected-web.js', 'injected.js'],
};
/** The CSP used for the user script world in Chrome, which needs `unsafe-eval` to run code. */
const INJECTED_WORLD_CSP = "script-src 'self' 'unsafe-inline' 'unsafe-eval';"
  + "style-src * 'unsafe-inline' data: blob:";

export const executeScript = !__.MV3
  ? async (tabId, code, runAt, frameId) => (await browser.tabs.executeScript(tabId, {
    code,
    frameId,
    [RUN_AT]: runAt,
  }))[0]
  : async (tabId, code, runAt, frameId) => {
    if (!userScriptsAPI) throw new Error(i18n('userScriptsPermissionNote'));
    return (await userScriptsAPI.execute({
      js: [{ code }],
      injectImmediately: runAt === 'document_start' || !!runAt,
      target: { tabId, frameIds: frameId == null ? undefined : [frameId] },
    }))[0].result;
  };

/**
 * Registers the injector, which every page needs before a script can be injected.
 * Nothing to do for MV2: its content scripts are declared in the manifest.
 * @return {Promise<string | void>} an error message when the injector could not be registered
 */
export const registerInjector = async (isInstall) => {
  if (!__.MV3) return;
  try {
    if (userScriptsAPI) await registerInjectorInUserScripts(isInstall);
    else await registerInjectorInScripting(isInstall);
  } catch (err) {
    if (!userScriptsAPI && !/userScripts/.test(err.message)) {
      // A real failure of the scripting path: worth seeing as it is.
      if (isInstall) console.error(err);
      return err;
    }
    // eslint-disable-next-line no-ex-assign
    err = +navigator.userAgent.match(/chrom\D+(\d{3,})/i)?.[1] >= 138
      ? i18n('userScriptsPermissionNote')
      : i18n('userScriptsPermissionNoteOld');
    if (isInstall) console.error(err);
    return err;
  }
};

async function registerInjectorInUserScripts(isInstall) {
  const api = userScriptsAPI;
  if (!api) throw new Error(i18n('userScriptsPermissionNote'));
  if (isInstall
    || !(await api.getScripts({ ids: [INJECTED_API_ID] }))[0]?.js[0].file
  ) await Promise.all([
    api.configureWorld({
      csp: INJECTED_WORLD_CSP,
      messaging: true,
    }),
    api.unregister().then(() => api.register([INJECTOR])),
  ]);
}

/**
 * The same injector through `chrome.scripting`, which needs no per-extension permission toggle.
 * `registerContentScripts` runs the files in the ordinary isolated world, which is exactly where
 * the MV2 build runs them, so the injected bundles behave the same way.
 */
async function registerInjectorInScripting(isInstall) {
  const api = chrome.scripting;
  if (!api?.registerContentScripts) throw new Error(i18n('userScriptsPermissionNote'));
  const [registered] = await api.getRegisteredContentScripts({ ids: [INJECTOR.id] });
  if (registered) return;
  try {
    await api.registerContentScripts([{ ...INJECTOR, persistAcrossSessions: true }]);
  } catch (err) {
    // A service worker can start twice in a row, and the loser of that race is harmless.
    if (isInstall || !/Duplicate script ID/.test(err.message)) throw err;
  }
}
