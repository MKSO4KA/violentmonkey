/**
 * The protocol for running page-realm code through the browser host.
 *
 * Chrome 128+ wraps a content script's isolated world in its own CSP (`script-src 'self'
 * 'wasm-unsafe-eval' 'inline-speculation-rules'`), so an extension there can neither `eval` nor
 * insert an inline <script>, which is the only way a userscript code string becomes a running
 * script. A host that cannot offer `chrome.userScripts` (WebView2 has no switch for it) instead
 * installs a small bridge into the page before any page script (see LiteBrowser's page_bridge.js);
 * that bridge relays a request to the host, and the host evaluates the code there, where no CSP
 * applies. The dispatches below are DOM events, so both halves of the extension can use them from
 * either world, and a ping is answered before `dispatch` returns.
 *
 * The same trick serves a second transport: the host can create an isolated world of its own
 * (`lb-realm` in LiteBrowser) and keep the code there, out of the page's hands. That world refuses
 * code without a token it issues at `document_start`, since nothing in a DOM event says which world
 * sent it — see `realmInit` below.
 */

const PING = 'lb-host-eval-ping';
const PONG = 'lb-host-eval-pong';
const REQUEST = 'lb-host-eval';
const RESPONSE = 'lb-host-eval-done';

/** @type {?boolean} */
let ok;

/** Whether this browser host evaluates page-realm code for the extension. */
export function hostEvalSupported() {
  if (ok == null) {
    ok = false;
    const onPong = () => { ok = true; };
    window::on(PONG, onPong, true);
    window::fire(new SafeCustomEvent(PING));
    window::off(PONG, onPong, true);
  }
  return ok;
}

/**
 * Runs `code` in the page realm through the host.
 *
 * The host answers out of band, so this settles a task later than the call: anything the code does
 * to the document has happened by then. It resolves with the error text when the code could not
 * run, or null.
 * @return {Promise<?string>}
 */
export function hostEval(code) {
  const token = safeGetUniqId();
  return new Promise(resolve => {
    const timer = setTimeout(() => done('the host did not answer'), 5000);
    const done = error => {
      clearTimeout(timer);
      window::off(RESPONSE, onDone, true);
      resolve(error);
    };
    const onDone = evt => {
      const detail = evt::getDetail();
      if (detail && detail.token === token) done(detail.error);
    };
    window::on(RESPONSE, onDone, true);
    window::fire(new SafeCustomEvent(REQUEST, {
      __proto__: null,
      detail: { __proto__: null, token, code },
    }));
  });
}

// The host's own isolated world, when it has one: a script that asked for `@inject-into content`
// runs there instead of in the page. The world's side of this protocol is LiteBrowser's
// `src/userscript_realm.js`; it refuses code without the token issued below.
const REALM_HELLO = 'lb-realm-hello';
const REALM_TOKEN = 'lb-realm-token';
const REALM_REQUEST = 'lb-realm-eval';
const REALM_RESPONSE = 'lb-realm-done';
const REALM_DENIED = 'lb-realm-denied';

/** @type {?string} the token that world issued to this document */
let realmToken;
/** Whether the handshake was tried: the world answers the first `hello` only. */
let realmAsked;

/**
 * Takes the token the host's isolated world issues, once per document.
 *
 * Called by the content script as early as it runs: that world hands the token to the first `hello`
 * and to nobody afterwards, and a page script that got there first would be able to run code there.
 * @return {boolean} whether this document has such a world
 */
export function realmInit() {
  if (!realmAsked) {
    realmAsked = true;
    const onToken = evt => {
      const detail = evt::getDetail();
      if (detail && detail.token) realmToken = detail.token;
    };
    window::on(REALM_TOKEN, onToken, true);
    window::fire(new SafeCustomEvent(REALM_HELLO));
    window::off(REALM_TOKEN, onToken, true);
  }
  return !!realmToken;
}

/** Whether the host gave this document an isolated world of its own. */
export const realmSupported = () => !!realmToken;

/** A detail written by the other world can throw when read here, and a throw would leave the caller
 * waiting for the timeout instead of reporting an answer. */
const readDetail = (evt) => {
  try {
    return evt::getDetail();
  } catch {
    return null;
  }
};

/** The world never answered, so this document cannot use it anymore. */
export const REALM_NO_ANSWER = 'the isolated world did not answer';
/** The world refused the request itself (handshake, token, replay): it will not take code either. */
export const REALM_REFUSED = 'refused by the isolated world: ';

/**
 * Whether an answer from the world means the world is unusable, rather than the code it was given
 * failing on its own. Only the former may send the script somewhere else: a broken script re-run in
 * the page would fail there too, and tearing the world down would hide it from the rest of the
 * document.
 * @param {string} error - an answer of `realmEval`
 */
export const isRealmGone = error => error === REALM_NO_ANSWER
  || `${error}`::slice(0, REALM_REFUSED.length) === REALM_REFUSED;

/**
 * Runs `code` in the host's isolated world, which belongs to the host and to the extension only.
 *
 * Same contract as `hostEval`: the answer comes a task later, with the error text or null.
 * @return {Promise<?string>}
 */
export function realmEval(code) {
  const token = safeGetUniqId();
  return new Promise(resolve => {
    const timer = setTimeout(() => done(REALM_NO_ANSWER), 5000);
    const done = error => {
      clearTimeout(timer);
      window::off(REALM_RESPONSE, onDone, true);
      window::off(REALM_DENIED, onDenied, true);
      resolve(error);
    };
    const onDone = evt => {
      const detail = readDetail(evt);
      if (detail && detail.token === token) done(detail.error);
    };
    const onDenied = evt => {
      const detail = readDetail(evt);
      if (detail && detail.token === token) done(REALM_REFUSED + detail.reason);
    };
    window::on(REALM_RESPONSE, onDone, true);
    window::on(REALM_DENIED, onDenied, true);
    window::fire(new SafeCustomEvent(REALM_REQUEST, {
      __proto__: null,
      // `auth` is the token of this document; without it the world does not run anything. It never
      // reaches a page script: the world's own listener is installed before the document has any
      // script of its own and seals the event (`stopImmediatePropagation`), so listeners that the
      // page adds later — at any `@run-at` — do not run for it.
      detail: { __proto__: null, token, code, auth: realmToken },
    }));
  });
}
