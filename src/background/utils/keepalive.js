/**
 * Keeps the service worker alive while a page is open.
 *
 * A document gets its userscripts over messaging: the injector content script runs at
 * `document_start` and asks here for the injection (`GetInjected`). A worker that was stopped for
 * idleness has to start before it can answer, and that start is the whole difference between a
 * script that runs at `document-start` and one that arrives a tenth of a second later, after the
 * page has already run its own code (measured: 2.5 ms when the worker was up, 140–280 ms when it
 * had to start).
 *
 * A browser stops an extension worker after ~30 s without work, so the open page keeps a port and
 * says something on it every 20 s: each message restarts that clock, and the worker stays up for as
 * long as anything is open. Only the top document does this — a hundred iframes pinging one worker
 * would be a battery bill with nothing to show for it.
 */
export const KEEPALIVE_PORT = 'lb-keepalive';

/** Open ports, kept so the worker does not drop them: a port with no listener is collected. */
const ports = new Set();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== KEEPALIVE_PORT) return;
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  // Answered so the page can tell a live worker from a silently dropped port.
  port.onMessage.addListener(() => {
    try {
      port.postMessage(1);
    } catch { /* the port is gone, which its own `onDisconnect` will report */ }
  });
});
