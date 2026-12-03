import { __CODE, bindEvents, CONSOLE_METHODS, fireBridgeEvent, META_STR } from '../util';
import { hostEval, hostEvalSupported, isRealmGone, realmEval, realmSupported } from '../host-eval';
import * as bridge from './bridge';
import { Run } from './cmd-run';
import { elemByTag, makeElem, nextTask, onElement, sendCmd } from './util';
import { isLogCapture } from './logs';

const kWrappedJSObject = 'wrappedJSObject';
let tardyQueue;
export let injectedInfo;
export let injectedRealms;
/** @type {{[runAt: VMScriptRunAt]: VMInjection.Script[]}} */
let contLists, pageLists;
/** @type {?boolean} */
let pageInjectable;
/** @type {?Promise} the host-backed page realm setup, once it was started */
let pageSandbox;
/** @type {?Promise} the host's isolated world, once it was asked for */
let realmSandbox;
/** Whether the host's world is up and takes code: decided per document, and it can be lost later. */
let realmMode;
/** Sends a message to the host's isolated world, once it answered */
let realmPost;
/** Buckets already handed to a realm, so a second call cannot inject the same scripts twice */
/** Content-realm scripts whose data and code have already been handed to the world. */
const delivered = createNullObj();
let frameEventWnd;
/** @type {ShadowRoot} */
let injectedRoot;
let invokeContent;
let nonce;
let getAttribute;
let querySelector;
/** The document's own `readyState`, read through the prototype so a page script cannot fake it */
const getReadyState = () => describeProperty(Document[PROTO], 'readyState').get.call(document);

// https://bugzil.la/1408996
let VMInitInjection = window[__.INIT_FUNC_NAME];
/** Avoid running repeatedly due to new `documentElement` or with declarativeContent in Chrome.
 * The prop's mode is overridden to be unforgeable by a userscript in content mode. */
setOwnProp(window, __.INIT_FUNC_NAME, 1, false);

if (!__.MV3) bridge.addHandlers({
  /**
   * FF bug workaround to enable processing of sourceURL in injected page scripts
   */
  InjectList: IS_FIREFOX && injectPageList,
});

export function injectPageSandbox(data) {
  // The page realm is set up once per document, and both `Expose` and `injectScripts` may ask.
  if (pageSandbox) return pageSandbox;
  pageInjectable = false;
  const VAULT_WRITER = data[kSessionId] + 'VW';
  const VAULT_WRITER_ACK = VAULT_WRITER + '*';
  const vaultId = safeGetUniqId();
  const handshakeId = safeGetUniqId();
  const contentId = safeGetUniqId();
  const webId = safeGetUniqId();
  nonce = data.nonce;
  if (hostEvalSupported()) {
    /* The host runs page code out of band, so the handshake answers a task later than this call.
     * The vault and opener tricks exist to survive a hostile same-origin opener, and only work with
     * a synchronous injection, so they are skipped: the host supplies the page realm instead. */
    pageSandbox = new Promise(resolve => {
      const timer = setTimeout(() => resolve(pageInjectable), 3000);
      window::on(handshakeId, evt => {
        handshaker(evt);
        clearTimeout(timer);
        resolve(pageInjectable);
      }, { capture: true, once: true });
      inject({
        code: `(${VMInitInjection})(${IS_FIREFOX},'${handshakeId}','${vaultId}')()`
          + `\n//# sourceURL=${VM_UUID}sandbox/injected-web.js`,
      });
    });
    return pageSandbox;
  }
  if (IS_FIREFOX) {
    // In FF, content scripts running in a same-origin frame cannot directly call parent's functions
    window::on(VAULT_WRITER, evt => {
      evt::stopImmediatePropagation();
      if (!frameEventWnd) {
        // setupVaultId's first event is the frame's contentWindow
        frameEventWnd = evt::getRelatedTarget();
      } else {
        // setupVaultId's second event is the vaultId
        frameEventWnd::fire(new SafeCustomEvent(VAULT_WRITER_ACK, {
          __proto__: null,
          detail: tellBridgeToWriteVault(evt::getDetail(), frameEventWnd),
        }));
        frameEventWnd = null;
      }
    }, true);
  } else {
    setOwnProp(global, VAULT_WRITER, tellBridgeToWriteVault, false);
  }
  if (useOpener(opener) || useOpener(window !== top && parent, true)) {
    startHandshake();
  } else {
    /* Sites can do window.open(sameOriginUrl,'iframeNameOrNewWindowName').opener=null, spoof JS
     * environment and easily hack into our communication channel before our content scripts run.
     * Content scripts will see `document.opener = null`, not the original opener, so we have
     * to use an iframe to extract the safe globals. Detection via document.referrer won't work
     * is it can be emptied by the opener page, too. */
    inject({ code: `parent["${vaultId}"] = [this, 0]`/* DANGER! See addVaultExports */ }, () => {
      if (!IS_FIREFOX || addVaultExports(window[kWrappedJSObject][vaultId])) {
        startHandshake();
      }
    });
  }
  return pageInjectable;

  function useOpener(opener, isFrame) {
    let ok = opener && (isFrame ? frameElement : describeProperty(opener.location, 'href').get);
    if (ok) {
      ok = false;
      if (IS_FIREFOX) {
        const setOk = evt => { ok = evt::getDetail(); };
        window::on(VAULT_WRITER_ACK, setOk, true);
        try {
          opener::fire(new SafeMouseEvent(VAULT_WRITER, { relatedTarget: window }));
          opener::fire(new SafeCustomEvent(VAULT_WRITER, { detail: vaultId }));
        } catch (e) { /* FF quirk or bug: opener may reject our fire */ }
        window::off(VAULT_WRITER_ACK, setOk, true);
      } else {
        ok = opener[VAULT_WRITER];
        ok = ok && ok(vaultId, window);
      }
    }
    return ok;
  }
  /** A page can read our script's textContent in a same-origin iframe via DOMNodeRemoved event.
   * Directly preventing it would require redefining ~20 DOM methods in the parent.
   * Instead, we'll send the ids via a temporary handshakeId event, to which the web-bridge
   * will listen only during its initial phase using vault-protected DOM methods.
   */
  function startHandshake() {
    /* With `once` the listener is removed before DOMNodeInserted is dispatched by appendChild,
     * otherwise a same-origin parent page could use it to spoof the handshake. */
    window::on(handshakeId, handshaker, { capture: true, once: true });
    inject({
      code: `(${VMInitInjection})(${IS_FIREFOX},'${handshakeId}','${vaultId}')()`
        + `\n//# sourceURL=${VM_UUID}sandbox/injected-web.js`,
    });
    // Clean up in case CSP prevented the script from running
    window::off(handshakeId, handshaker, true);
  }
  function handshaker(evt) {
    pageInjectable = true;
    evt::stopImmediatePropagation();
    bridge.setPost(bindEvents(contentId, webId, bridge.onHandle, true));
    fireBridgeEvent(`${handshakeId}*`, [webId, contentId]);
  }
}

/**
 * Sets up the isolated world the host created for this document, where a script that asked for
 * `@inject-into content` runs when the extension's own world cannot `eval`.
 *
 * The bundle is the same `injected-web.js` the page realm gets; the spec below is what makes that
 * instance take the realm branch and talk to this world over the event pair the page bridge uses.
 * The vault and opener tricks are skipped here: they defend the page realm against a hostile
 * same-origin opener, and a world the page cannot reach has nothing of the sort to defend against.
 * @return {Promise<boolean>} whether the world answered
 */
export function injectRealmSandbox() {
  if (realmSandbox) return realmSandbox;
  const contentId = safeGetUniqId();
  const webId = safeGetUniqId();
  const readyId = safeGetUniqId();
  // Registered before the install, so the world can answer as soon as it is up.
  realmPost = bindEvents(contentId, webId, msg => bridge.onHandle(msg, CONTENT), true);
  realmSandbox = new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 3000);
    const done = ok => {
      clearTimeout(timer);
      resolve(ok);
    };
    window::on(readyId, () => done(true), { capture: true, once: true });
    realmEval(`window.__lbRealmSpec={content:'${contentId}',web:'${webId}'};`
      + `(${VMInitInjection})(${IS_FIREFOX})(null,console);`
      + 'delete window.__lbRealmSpec;'
      + `window.dispatchEvent(new CustomEvent('${readyId}'))`
      + `\n//# sourceURL=${VM_UUID}sandbox/injected-web.js`)
      .then(error => {
        if (error) {
          log(ERROR, ['lb-realm'], error);
          done(false);
        }
      });
  });
  // A world that never answered must leave nothing behind: the scripts it was meant to run belong to
  // the page realm then, and a later document is free to try again.
  realmSandbox.then(ok => {
    if (!ok) {
      realmSandbox = null;
      realmPost = null;
      realmMode = false;
    }
  });
  return realmSandbox;
}

/**
 * @param {VMInjection} data
 * @param {VMInjection.Info} info
 * @param {boolean} isXml
 */
export async function injectScripts(data, info, isXml) {
  const { errors, [MORE]: more } = data;
  const BODY = 'body';
  const CACHE = 'cache';
  if (errors) {
    logging.warn(errors);
  }
  injectedInfo = { __proto: null, [PAGE]: info, [CONTENT]: info };
  injectedRealms = createNullObj();
  setPrototypeOf(bridge.setCache(data[CACHE]), null);
  bridge.setPathMaps(createNullObj());
  /** The page realm setup, started but not waited for until a page script actually needs it. */
  let pageReady;
  if (isXml || data[FORCE_CONTENT]) {
    pageInjectable = false;
  } else if (pageSandbox) {
    // Started earlier for `Expose`: a page script must not be triaged before it answers.
    pageReady = pageSandbox;
  } else if (data[PAGE] && pageInjectable == null) {
    pageReady = injectPageSandbox(data);
  }
  // A content-realm script runs in the host's isolated world when the document has one, and that
  // world has to exist before the first of them is triaged into it.
  realmMode = data[SCRIPTS].length && realmSupported() && await injectRealmSandbox();
  /* A page script is run by the host, and `ExecuteScript` reaches the renderer only once the
   * document's main thread is free — on a fast page that is after `load` (measured: an answer
   * 424 ms behind a 400 ms busy loop). A content script needs nothing from that world, so it is
   * triaged and handed over first: a `document-start` script must not wait for another realm's
   * work, and the realm it does use answers within a few milliseconds. */
  const deferred = [];
  for (const scr of data[SCRIPTS]) {
    if (!pageInjectable && scr[INJECT_INTO] !== CONTENT) deferred.push(scr);
    else triageScript(scr);
  }
  tardyQueue = createNullObj();
  if (deferred.length && contLists) await injectAll('start');
  if (pageReady) await pageReady;
  // The page realm's handshake replaced `bridge.post` with its own channel: the relay has to sit on
  // top of the new one, or every later content script would be sent to the page world.
  if (contLists) setupContentInvoker();
  for (const scr of deferred) {
    // Triage is what puts a script into a realm, so it runs either way; with the host's world the
    // code never goes through `executeScript`, so the background is not asked to run anything.
    triageScript(scr);
  }
  const toContent = [];
  for (const scr of data[SCRIPTS]) {
    if (scr[INJECT_INTO] === CONTENT && !realmMode) {
      safePush(toContent, [scr.id, scr.key.data]);
    }
  }
  const moreData = (more || toContent.length)
    && sendFeedback(toContent, more);
  const wasInjectableFF = IS_FIREFOX && !nonce && pageInjectable;
  const pageBodyScripts = pageLists?.[BODY];
  if (wasInjectableFF) {
    getAttribute = Element[PROTO].getAttribute;
    querySelector = document.querySelector;
  }
  tardyQueue = createNullObj();
  // Using a callback to avoid a microtask tick when the root element exists or appears.
  await onElement('*', injectAll, 'start');
  if (realmMode) {
    // A browser runs registered content scripts at the runAt they asked for, and the host's world
    // has nobody to do that, so the buckets it would have timed are timed here. `document-body`
    // rides with `document-start`, the way `executeScript` treats it; `end` and `idle` come after.
    if (contLists?.[BODY]) await realmAll(BODY);
    if (contLists?.end || contLists?.idle) realmLater().catch(logging.error);
  }
  if (pageBodyScripts || contLists?.[BODY]) {
    await onElement(BODY, !wasInjectableFF || !pageBodyScripts ? injectAll : arg => {
      if (didPageLoseInjectability(toContent, pageBodyScripts)) {
        pageLists = null;
        contLists ??= createNullObj();
        const arr = contLists[BODY];
        if (arr) {
          for (const scr of pageBodyScripts) safePush(arr, scr);
        } else {
          contLists[BODY] = pageBodyScripts;
        }
        sendFeedback(toContent);
      }
      injectAll(arg);
    }, BODY);
  }
  if (more && (data = await moreData)) {
    assign(bridge.cache, data[CACHE]);
    if (getReadyState() === 'loading') {
      await new SafePromise(resolve => {
        /* Since most sites listen to DOMContentLoaded on `document`, we let them run first
         * by listening on `window` which follows `document` when the event bubbles up. */
        on('DOMContentLoaded', resolve, { once: true });
      });
      await 0; // let the site's listeners on `window` run first
    }
    if (wasInjectableFF && didPageLoseInjectability(toContent, data[SCRIPTS])) {
      sendFeedback(toContent);
    }
    // A document whose first batch carried no content scripts still receives them here, and
    // `injectAll` needs the world's relay to deliver one: without it they would be dropped.
    if (!realmMode && realmSupported() && data[SCRIPTS].some(scr => scr[INJECT_INTO] === CONTENT)) {
      realmMode = await injectRealmSandbox();
    }
    for (const scr of data[SCRIPTS]) {
      triageScript(scr);
    }
    await injectAll('end');
    await injectAll('idle');
  }
  // release for GC
  injectedInfo = contLists = pageLists = VMInitInjection = null;
}

function didPageLoseInjectability(toContent, scripts) {
  // A host-backed page realm runs code regardless of the page's CSP, so it cannot be lost this way.
  if (hostEvalSupported()) return;
  let res;
  if (!toContent) { // self-invoked
    pageInjectable = false;
  } else if (
    !(res = document::querySelector('meta[http-equiv="content-security-policy" i]')) ||
    !res::getAttribute('content')
  ) {
    return; // no CSP element in DOM, [un]reasonably assuming it's not removed
  } else {
    toContent.length = 0;
  }
  for (const scr of scripts) {
    const realm = scr[INJECT_INTO];
    if (realm === PAGE
    || realm === AUTO && bridge.injectInto !== CONTENT) {
      if (toContent) safePush(toContent, [scr.id, scr.key.data]);
      else scr[INJECT_INTO] = CONTENT;
    }
  }
  res = toContent?.length;
  if (res && pageInjectable) { // may have been cleared when handling pageBodyScriptsFF
    const testId = safeGetUniqId();
    const obj = window[kWrappedJSObject];
    inject({ code: `window["${testId}"]=1` });
    res = obj[testId] !== 1;
    if (res) didPageLoseInjectability(null, scripts);
    else delete obj[testId];
  }
  return res;
}

function sendFeedback(toContent, more) {
  return sendCmd('InjectionFeedback', {
    [FORCE_CONTENT]: !pageInjectable,
    [CONTENT]: toContent,
    [MORE]: more,
    // What this document has, so the reply's triage keeps `@inject-into content` scripts content.
    realm: realmSupported(),
    url: IS_FIREFOX && location.href,
  });
}

function triageScript(script) {
  let realm = script[INJECT_INTO];
  realm = (realm === AUTO && !pageInjectable) || realm === CONTENT
    ? CONTENT
    : pageInjectable && PAGE;
  if (realm) {
    const lists = realm === CONTENT
      ? contLists || (contLists = createNullObj())
      : pageLists || (pageLists = createNullObj());
    const { gmi, [META_STR]: metaStr, pathMap, [RUN_AT]: runAt } = script;
    const list = lists[runAt] || (lists[runAt] = []);
    safePush(list, script);
    setOwnProp(gmi, 'scriptMetaStr', metaStr[0]
      || script.code[metaStr[1]]::slice(metaStr[2], metaStr[3]));
    delete script[META_STR];
    if (pathMap) bridge.pathMaps[script.id] = pathMap;
  } else {
    bridge.ids[script.id] = ID_BAD_REALM;
  }
  return realm;
}

function inject(item, iframeCb, toRealm) {
  const { code } = item;
  const isCodeArray = isObject(code);
  if (toRealm || hostEvalSupported()) {
    // The promise matters for `@unwrap`, whose `Run` must not happen before the code is there.
    return (toRealm ? realmEval : hostEval)(isCodeArray ? code.join('') : code)
      // The answer must survive: a caller decides what a failed run means, and dropping it here
      // left every failure looking like a successful injection.
      .then(error => { if (error) log(ERROR, [item.displayName], error); return error; })
      .then(iframeCb && (() => iframeCb()));
  }
  const script = makeElem('script', !isCodeArray && code);
  // Firefox ignores sourceURL comment when a syntax error occurs so we'll print the name manually
  const onError = IS_FIREFOX && !iframeCb && (e => {
    const { stack } = e[ERROR];
    if (!stack || `${stack}`.includes(VM_UUID)) {
      log(ERROR, [item.displayName + ':' + e.lineno + ':' + e.colno], e[ERROR]);
      e.preventDefault();
    }
  });
  const div = makeElem('div');
  // Hiding the script's code from mutation events like DOMNodeInserted or DOMNodeRemoved
  const divRoot = injectedRoot || div::attachShadow({ mode: 'closed' });
  if (isCodeArray) {
    safeApply(append, script, code);
  }
  addNonceAttribute(script);
  let iframe;
  let iframeDoc;
  if (iframeCb) {
    iframe = makeElem('iframe', {
      /* Preventing other content scripts */// eslint-disable-next-line no-script-url
      src: 'javascript:void 0',
      sandbox: 'allow-same-origin allow-scripts',
      style: 'display:none!important',
    });
    /* In FF the opener receives DOMNodeInserted attached at creation so it can see window[0] */
    if (!IS_FIREFOX) {
      divRoot::appendChild(iframe);
    }
  } else {
    divRoot::appendChild(script);
  }
  if (onError) {
    window::on(ERROR, onError);
  }
  if (!injectedRoot) {
    // When using declarativeContent there's no documentElement so we'll append to `document`
    (elemByTag('*') || document)::appendChild(div);
  }
  if (onError) {
    window::off(ERROR, onError);
  }
  if (iframeCb) {
    injectedRoot = divRoot;
    if (IS_FIREFOX) divRoot::appendChild(iframe);
    // Can be removed in DOMNodeInserted by a hostile web page or CSP forbids iframes(?)
    if ((iframeDoc = iframe.contentDocument)) {
      iframeDoc::getElementsByTagName('*')[0]::appendChild(script);
      iframeCb();
    }
    iframe::remove();
    injectedRoot = null;
  }
  // Clean up in case something didn't load
  script::remove();
  div::remove();
}

/** @param {VMScriptRunAt} runAt */
async function injectAll(runAt) {
  if (contLists) {
    // Idempotent: it re-wraps a channel the page realm replaced, so every stage calls it.
    setupContentInvoker();
  }
  for (let inPage = 1; inPage >= 0; inPage--) {
    if (!inPage && realmPost) {
      // Content-realm scripts live in the host's world, which also needs their code handed over.
      await realmAll(runAt);
      continue;
    }
    const realm = inPage ? PAGE : CONTENT;
    const lists = inPage ? pageLists : contLists;
    const items = lists?.[runAt];
    if (items) {
      bridge.post('ScriptData', { items, info: injectedInfo[realm], logCapture: isLogCapture() }, realm);
      injectedInfo[realm] = false; // must be a sendable value to have own prop in the receiver
      injectedRealms[realm] = true;
      for (const { id, meta: { grant } } of items) {
        tardyQueue[id] = 1;
        if (!grant.length) bridge.grantless[realm] = 1;
      }
      if (!inPage) nextTask()::then(() => tardyQueueCheck(items));
      /* A stage is handed over in its entirety before the next one starts: the code of each script
       * runs in another task (the page realm is the host's, the content realm is a world of its
       * own), so lists of two stages left unattended would reach their scripts in whatever order
       * the answers happened to arrive — a `document-start` script after a `document-idle` one. */
      else if (!IS_FIREFOX) await injectPageList(runAt);
    }
  }
}

async function injectPageList(runAt) {
  const scripts = pageLists[runAt];
  for (const scr of scripts) {
    if (scr.code) {
      if (runAt === 'idle') await nextTask();
      if (runAt === 'end') await 0;
      tardyQueueCheck([scr]);
      // Exposing window.vmXXX setter just before running the script to avoid interception
      if (!scr.meta.unwrap) bridge.post('Plant', scr.key);
      // A host-backed page realm answers a task later, so the code is only there afterwards:
      // `@unwrap` must not tell the page to run a script it has not received yet.
      const error = await inject(scr);
      scr.code = '';
      if (error) {
        // The page realm answered with a failure in the script itself: report the run and the
        // reason, or the record stays `injected` for as long as the document lives.
        Run(scr.id);
        reportFailure(scr, error);
      } else if (scr.meta.unwrap) Run(scr.id);
    }
  }
}

/**
 * Delivers one bucket of content-realm scripts to the host's world: the script data first, so the
 * setter for each script key is in place, then the code of each, which a browser would have run by
 * itself had the script been registered with it.
 * @param {VMScriptRunAt} runAt
 * @return {Promise<void> | void}
 */
async function realmAll(runAt) {
  const items = contLists?.[runAt];
  // Delivery is tracked per script: a bucket can grow after it was first delivered (`more`, a later
  // batch), and a bucket-level flag would silently drop every script added afterwards.
  const fresh = items?.filter(scr => !delivered[scr.id]);
  if (!fresh?.length) return;
  for (const scr of fresh) delivered[scr.id] = 1;
  if (!await ensureRealmMode(fresh)) return fallbackToPage(fresh);
  const payload = {
    items: fresh.map(withoutSource),
    info: injectedInfo[CONTENT],
    logCapture: isLogCapture(),
  };
  /* The world's own channel, not `bridge.post`: the page realm's channel is installed by its
   * handshake and may not exist yet, and this delivery must not wait for it. */
  (realmPost || bridge.post)('ScriptData', payload);
  injectedInfo[CONTENT] = false; // must be a sendable value to have own prop in the receiver
  injectedRealms[CONTENT] = true;
  for (const { id, meta: { grant } } of fresh) {
    tardyQueue[id] = 1;
    if (!grant.length) bridge.grantless[CONTENT] = 1;
  }
  nextTask()::then(() => tardyQueueCheck(fresh));
  return realmList(runAt, fresh);
}

/**
 * What the host's world is told about a script: everything but its source.
 *
 * The world installs the setter for the script's key from this item and builds the GM API wrapper
 * from it, while the code itself arrives separately, through `realmEval`. An item it was handed
 * stays in that world's own map for the rest of the document's life, so a source carried along with
 * it would stay alive long after the script ran. `__CODE` holds the same chunks under a symbol, so
 * it is dropped as well — `assign` copies symbol properties, unlike a serialization.
 * @param {VMInjection.Script} scr
 * @return {VMInjection.Script}
 */
function withoutSource(scr) {
  const copy = assign(createNullObj(), scr);
  delete copy.code;
  delete copy[__CODE];
  return copy;
}

/** Brings the host's world up for a bucket that appeared after the first one. */
async function ensureRealmMode(items) {
  if (realmMode) return true;
  if (!items?.length || !realmSupported()) return false;
  realmMode = !!(await injectRealmSandbox());
  return realmMode;
}

/**
 * Runs content-realm scripts in the page realm, which is what a document whose world failed gets:
 * the isolation is gone, but a script that runs beats a script that silently vanished.
 * @param {VMInjection.Script[]} items
 */
async function fallbackToPage(items) {
  for (const scr of items) {
    const code = scr.code || await sendCmd('GetWrappedCode', { id: scr.id });
    if (!code) {
      log(ERROR, [scr.displayName], 'no code for a script that lost its realm');
      reportFailure(scr, 'no code for a script that lost its realm');
      continue;
    }
    scr.code = '';
    tardyQueueCheck([scr]);
    const error = await inject({ code, displayName: scr.displayName }, null, false);
    if (error) {
      Run(scr.id);
      reportFailure(scr, error);
    } else if (scr.meta.unwrap) Run(scr.id);
  }
}

/**
 * @param {VMScriptRunAt} runAt
 * @param {VMInjection.Script[]} items - the scripts this call delivers, already marked as delivered
 */
async function realmList(runAt, items) {
  for (const scr of items) {
    if (runAt === 'idle') await nextTask();
    if (runAt === 'end') await 0;
    // The injection usually carries the code, but a fast path prepared before the document (`xhr`)
    // cannot know the host has a world here, so it is asked for when it is missing.
    const code = scr.code || await sendCmd('GetWrappedCode', { id: scr.id });
    if (!code) {
      log(ERROR, [scr.displayName], 'the host realm got no code');
      reportFailure(scr, 'the host realm got no code');
      continue;
    }
    scr.code = ''; // one shot: the world has the code once it answers
    tardyQueueCheck([scr]);
    // The realm installed a setter for the script's key, so the assignment at the start of this
    // code is what runs the script, the same way a browser-run content script starts.
    const error = await inject({ code, displayName: scr.displayName }, null, true);
    if (error && isRealmGone(error)) {
      // The world answered the handshake and then died: this script and the rest run in the page.
      realmMode = false;
      realmSandbox = null;
      realmPost = null;
      await fallbackToPage([scr]);
    } else if (error) {
      /* The world took the code, so the script belongs to the content realm, and this run is the
       * only one there is: a wrapped script whose code failed never reached its setter, and nothing
       * would report a run afterwards. The failure goes to the background, where the MCP tools read
       * it, instead of leaving the script looking like it is still starting. */
      Run(scr.id, CONTENT);
      reportFailure(scr, error);
    } else if (scr.meta.unwrap) {
      // Nothing sends `Run` for unwrapped code: it has no setter to trigger the receiver's callback.
      Run(scr.id, CONTENT);
    }
  }
}

/**
 * Tells the background a script did not run, so its record is not left "pending" and a log entry is
 * there for an agent watching the tab. The error itself is already in the console, see `inject()`.
 * @param {VMInjection.Script} scr
 * @param {?string | Error} error
 */
function reportFailure({ id }, error) {
  sendCmd('MarkFailed', { id, error: `${error?.message || error}` }).catch(logging.error);
}

/** The `document-end` and `document-idle` buckets, at the moments a browser would run them. */
async function realmLater() {
  if (getReadyState() === 'loading') {
    await new SafePromise(resolve => on('DOMContentLoaded', resolve, { once: true }));
  }
  await realmAll('end');
  await nextTask();
  await realmAll('idle');
}

/**
 * Relays this world's messages: to the content realm for a content script, to the page otherwise.
 *
 * Installed more than once on purpose. A page-realm handshake puts a channel of its own over
 * `bridge.post` (`handshaker` in `injectPageSandbox`), and a wrapper installed before that would be
 * left underneath it: a message meant for the content realm would then travel to the page world,
 * where the setter for the script's key never fires and the script silently does not run at all.
 */
let contentPostWrapper;
/** The channel the current wrapper was installed over. */
let contentPostBase;

function setupContentInvoker() {
  // With a host realm the content scripts live there, and this world only relays their messages.
  if (!invokeContent) {
    invokeContent = realmPost || VMInitInjection(IS_FIREFOX)(bridge.onHandle, logging);
  }
  /* Before the page realm answers there is no channel to the page at all, and a wrapper installed
   * then would hold nothing to forward a page message to. The content realm is reached through
   * `realmPost` directly until that channel exists (see `realmAll`), and the wrapper goes on top of
   * the first real channel — whichever way round the two realms happen to arrive. */
  const base = bridge.post;
  if (typeof base !== 'function' || base === contentPostWrapper) return;
  contentPostBase = base;
  contentPostWrapper = (cmd, params, realm, node) => {
    (realm === CONTENT ? invokeContent : contentPostBase)(cmd, params, undefined, node);
  };
  bridge.setPost(contentPostWrapper);
}

/**
 * Chrome doesn't fire a syntax error event, so we'll mark ids that didn't start yet
 * as "still starting", so the popup can show them accordingly.
 */
function tardyQueueCheck(scripts) {
  for (const { id } of scripts) {
    if (tardyQueue[id]) {
      if (bridge.ids[id] === 1) bridge.ids[id] = ID_INJECTING;
      delete tardyQueue[id];
    }
  }
}

function tellBridgeToWriteVault(vaultId, wnd) {
  if (bridge.post) { // may be absent if this page doesn't have scripts
    bridge.post('WriteVault', vaultId, PAGE, wnd);
    return true;
  }
}

export function addNonceAttribute(script) {
  if (nonce) script::setAttribute('nonce', nonce);
}

function addVaultExports(vaultSrc) {
  if (!vaultSrc) return; // blocked by CSP
  const exports = cloneInto(createNullObj(), document);
  // In FF a detached iframe's `console` doesn't print anything, we'll export it from content
  const exportedConsole = cloneInto(createNullObj(), document);
  CONSOLE_METHODS::forEach(k => {
    exportedConsole[k] = exportFunction(logging[k], document);
    /* global exportFunction */
  });
  exports.console = exportedConsole;
  // vaultSrc[0] is the iframe's `this`
  // DANGER! vaultSrc[1] must be initialized in injectPageSandbox to prevent prototype hooking
  vaultSrc[1] = exports;
  return true;
}
