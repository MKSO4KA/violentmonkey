/**
 * Tabs the user allowed an agent to act on.
 *
 * Two layers on purpose. The session set holds tab ids: it is synchronous, and it dies with the
 * tab, so a recycled id can never inherit someone else's permission. The durable set holds the
 * exact URLs the user ticked in the settings page and lives in the extension's own storage, so a
 * browser restart does not turn one approval into a chore the agent has to ask for again. A tab
 * becomes granted when either layer covers it, and the URL has to match exactly: a different page
 * in the same tab is a different permission.
 */

const S_GRANTS = 'mcp-grants';

/** @type {Set<number>} tab ids granted in this session */
const grants = new Set();
/** @type {Set<string>} URLs granted by the user, kept across restarts */
const urls = new Set();
/** @type {?Promise<void>} the one read of the saved list */
let loading;

const readSaved = async () => {
  try {
    const { [S_GRANTS]: saved } = await chrome.storage.local.get(S_GRANTS);
    for (const url of saved?.urls || []) {
      if (typeof url === 'string' && url) urls.add(url);
    }
  } catch {
    // An unreadable record simply means nothing is granted yet
  }
};

/** Reads the durable grants once; every caller shares the same read. */
export const loadGrants = () => {
  loading ||= readSaved();
  return loading;
};

const save = () => {
  try {
    Promise.resolve(chrome.storage.local.set({ [S_GRANTS]: { urls: [...urls] } })).catch(() => {});
  } catch {
    // A storage that is gone must not break the grant that is already in memory
  }
};

export const hasGrant = tabId => grants.has(tabId);

/** Whether this exact URL was allowed by the user, now or in an earlier session. */
export const grantedUrl = url => !!url && urls.has(url);

/** @param {number} tabId @param {string} [url] the page the tab shows, kept for the next session */
export const grantTab = (tabId, url) => {
  if (tabId >= 0) grants.add(tabId);
  if (url && !urls.has(url)) {
    urls.add(url);
    save();
  }
};

/** @param {number} tabId @param {string} [url] drops the durable grant of that page too */
export const revokeTab = (tabId, url) => {
  if (tabId >= 0) grants.delete(tabId);
  if (url && urls.delete(url)) save();
};

/** @returns {number[]} tab ids granted in this session */
export const listGrants = () => [...grants];

/** @returns {string[]} every URL the user allowed, open in a tab or not */
export const listGrantedUrls = () => [...urls];
