/**
 * A grant the user gave must survive a browser restart. The session set of tab ids cannot do that:
 * tab ids are new after a restart, so the durable part is keyed by the exact URL instead.
 */

/** Storage shared by every "worker" the test starts, standing in for the extension's own disk. */
let disk;

beforeEach(() => {
  disk = {};
  global.chrome.storage.local.get = jest.fn(async key => ({ [key]: disk[key] }));
  global.chrome.storage.local.set = jest.fn(async items => Object.assign(disk, items));
});

/** One worker: a fresh module registry, so nothing survives in memory between the calls. */
function newWorker() {
  let grants;
  jest.isolateModules(() => {
    grants = require('@/background/utils/mcp-grants');
  });
  return grants;
}

describe('mcp grants', () => {
  test('a granted tab is allowed in this session', () => {
    const w = newWorker();
    w.grantTab(7, 'https://example.com/page');
    expect(w.hasGrant(7)).toBe(true);
    expect(w.grantedUrl('https://example.com/page')).toBe(true);
    w.revokeTab(7, 'https://example.com/page');
    expect(w.hasGrant(7)).toBe(false);
  });

  test('the URL outlives the worker, the tab id does not', async () => {
    const before = newWorker();
    before.grantTab(7, 'https://example.com/page');

    const after = newWorker();
    expect(after.hasGrant(7)).toBe(false); // a recycled id must not inherit anything
    await after.loadGrants();
    expect(after.grantedUrl('https://example.com/page')).toBe(true);
    after.grantTab(11, 'https://example.com/page');
    expect(after.hasGrant(11)).toBe(true);
  });

  test('another page of the same site is a different permission', async () => {
    const before = newWorker();
    before.grantTab(7, 'https://example.com/page');

    const after = newWorker();
    await after.loadGrants();
    expect(after.grantedUrl('https://example.com/other')).toBe(false);
    expect(after.grantedUrl('https://example.com.evil.test/page')).toBe(false);
    expect(after.grantedUrl('')).toBe(false);
    expect(after.grantedUrl(undefined)).toBe(false);
  });

  test('revoking forgets the URL for the next session too', async () => {
    const before = newWorker();
    before.grantTab(7, 'https://example.com/page');
    before.revokeTab(7, 'https://example.com/page');

    const after = newWorker();
    await after.loadGrants();
    expect(after.grantedUrl('https://example.com/page')).toBe(false);
    expect(after.listGrantedUrls()).toEqual([]);
  });

  test('a tab id without a URL is session-only', async () => {
    const before = newWorker();
    before.grantTab(3);
    expect(before.listGrantedUrls()).toEqual([]);

    const after = newWorker();
    await after.loadGrants();
    expect(after.grantedUrl('https://example.com/page')).toBe(false);
    expect(after.hasGrant(3)).toBe(false);
  });

  test('a saved record that cannot be read grants nothing', async () => {
    global.chrome.storage.local.get = jest.fn(async () => {
      throw new Error('storage is gone');
    });
    const w = newWorker();
    await expect(w.loadGrants()).resolves.toBeUndefined();
    expect(w.grantedUrl('https://example.com/page')).toBe(false);
  });

  test('a saved record of the wrong shape grants nothing', async () => {
    disk['mcp-grants'] = { urls: [null, 42, '', 'https://example.com/page'] };
    const w = newWorker();
    await w.loadGrants();
    expect(w.listGrantedUrls()).toEqual(['https://example.com/page']);
  });
});
