import * as bridge from './bridge';
import { onClipboardCopy } from './clipboard';
import { injectPageSandbox, injectScripts } from './inject';
import { setLogCapture } from './logs';
import { setMcp } from './mcp';
import './notifications';
import { download } from './requests';
import './tabs';
import { sendCmd } from './util';
import { isEmpty, XHR_COOKIE_RE } from '../util';
import { realmInit } from '../host-eval';
import { Run, finish } from './cmd-run';

// The host's isolated world hands its token to the first `hello` only, and a page script that got
// there first would be able to run code in it: this has to run before anything else in the document.
const hasHostRealm = realmInit();

/**
 * Keeps the background worker from being stopped while this page is open.
 *
 * A worker that has to start answers `GetInjected` a tenth of a second late, which is the whole
 * reason a `document-start` script runs after the page's own code; a page that says something every
 * 20 s keeps it up (a browser stops it after ~30 s of silence). Only the top document: every frame
 * would otherwise hold a port of its own, with nothing to show for it.
 */
if (__.MV3 && window === top) keepWorkerAwake();

function keepWorkerAwake() {
  /** @type {?chrome.runtime.Port} */
  let port;
  const reconnect = () => {
    try {
      port = chrome.runtime.connect({ name: 'lb-keepalive' });
    } catch {
      port = null; // the extension is being reloaded or is gone
      return;
    }
    port.onMessage.addListener(() => {});
    port.onDisconnect.addListener(() => {
      port = null;
      // A worker that was stopped drops every port; the next tick connects again.
    });
  };
  const tick = () => {
    if (!port) reconnect();
    try {
      port?.postMessage(1);
    } catch {
      port = null;
    }
  };
  reconnect();
  setInterval(tick, 20000);
}


// Make sure to call obj::method() in code that may run after CONTENT userscripts
async function init() {
  const isXml = document instanceof XMLDocument;
  const canReg = __.MV3 || IS_FIREFOX && Event[PROTO].composedPath;
  /** Could be a DOM element with an `id` attribute equal to ours */
  const regRaw = canReg && global[VIOLENTMONKEY];
  const regData = regRaw?.[kSessionId] && delete global[VIOLENTMONKEY] && regRaw;
  const xhrData = getXhrInjection(regData);
  const dataPromise = sendCmd('GetInjected', {
    /* In FF93 sender.url is wrong: https://bugzil.la/1734984,
     * in Chrome sender.url is ok, but location.href is wrong for text selection URLs #:~:text= */
    url: IS_FIREFOX && location.href,
    // XML document's appearance breaks when script elements are added
    [FORCE_CONTENT]: isXml,
    done: !!(regData || xhrData),
    // Whether this document has the host's isolated world: the background cannot see it, and only
    // a `@inject-into content` script's triage depends on the answer.
    realm: hasHostRealm,
  }, {
    retry: true,
  });
  // Even the cached/fast injection path needs this document's private MCP token.
  setMcp(dataPromise);
  // detecting if browser.contentScripts is usable, it was added in FF59 as well as composedPath
  /** @type {VMInjection} */
  const data = regData || xhrData || await (canReg ? getRegistration(dataPromise) : dataPromise);
  const info = data.info;
  const injectInto = data[INJECT_INTO];
  // Decided by the host when it replies, so it travels with the injection below
  setLogCapture(data[kLogCapture]);
  bridge.init(data);
  if (IS_FIREFOX && !data.clipFF) {
    off('copy', onClipboardCopy, true);
  }
  if (IS_FIREFOX && info) { // must redefine now as it's used by injectPageSandbox
    // In MV2 build `IS_FIREFOX` is compiled to `IS_FIREFOX_MV2`
    IS_FIREFOX_MV2 = parseFloat(info.ua.browserVersion); // eslint-disable-line no-global-assign
  }
  // `injectPageSandbox` answers a boolean, or a promise of one when a host supplies the page realm.
  if (data[EXPOSE] != null && !isXml && await injectPageSandbox(data)) {
    bridge.addHandlers({ GetScriptVer: true });
    bridge.post('Expose', data[EXPOSE]);
  }
  if (IS_FIREFOX && topRenderMode) {
    bridge.addBackgroundHandlers({
      /** @param {[Blob, string]} args */
      Download(args) {
        download(args[0], args[1]);
        return true;
      },
    }, true/*even when no scripts*/);
  }
  if (objectKeys(bridge.ids).length) {
    bridge.onScripts.forEach(fn => fn(data));
    await injectScripts(data, info, isXml);
  }
  bridge.end();
  finish(injectInto);
}

bridge.addBackgroundHandlers({
  [VIOLENTMONKEY]: () => true,
  Stop: stop,
}, true);

bridge.addBackgroundHandlers({
  Command: data => bridge.post('Command', data, bridge.ids[data.id]),
  Run: id => Run(id, CONTENT),
  UpdatedValues(data) {
    const dataPage = createNullObj();
    const dataContent = createNullObj();
    objectKeys(data)::forEach((id) => {
      (bridge.ids[id] === CONTENT ? dataContent : dataPage)[id] = data[id];
    });
    if (!isEmpty(dataPage)) bridge.post('UpdatedValues', dataPage);
    if (!isEmpty(dataContent)) bridge.post('UpdatedValues', dataContent, CONTENT);
  },
});

bridge.addHandlers({
  CookieDelete: REIFY,
  CookieList: REIFY,
  CookieSet: REIFY,
  Log: data => safeApply(logging[data[0]], logging, data[1]),
  TabFocus: REIFY,
  UpdateValue: REIFY,
});

// A content script's failures used to be swallowed outside Firefox, which hides a broken injection.
init().catch(logging.error);

async function getRegistration(viaMessaging) {
  if (__.DEBUG) viaMessaging.then(console.info.bind(null, 'GetInjected'));
  const data = await SafePromise.race([
    // global !== window in FF content scripts
    new SafePromise(resolve => { global[VIOLENTMONKEY] = resolve; }),
    viaMessaging,
  ]);
  delete global[VIOLENTMONKEY];
  return data;
}

function getXhrInjection(regData) {
  try {
    const key = VM_UUID.match(XHR_COOKIE_RE)[1];
    // Accessing document.cookie may throw due to CSP sandbox
    const cookieValue = document.cookie.split(`${key}=`)[1];
    const blobId = cookieValue && cookieValue.split(';', 1)[0];
    if (blobId) {
      document.cookie = `${key}=0; max-age=0; SameSite=Lax`; // this removes our cookie
      if (regData) return;
      const xhr = new XMLHttpRequest();
      const url = `blob:${VM_UUID}${blobId}`;
      xhr.open('get', url, false); // `false` = synchronous
      xhr.send();
      URL.revokeObjectURL(url);
      return JSON.parse(xhr[kResponse]);
    }
  } catch { /* NOP */ }
}
