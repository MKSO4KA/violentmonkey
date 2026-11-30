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
