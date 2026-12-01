/**
 * A tab that never loaded the watch history (a watch or shorts page opened directly, the home page
 * with its support off) must not write its nearly empty history over sync storage. 0.30.0 did: a
 * watch page opened in a new tab replaced sync with the videos watched in that tab.
 */

const { loadUtil, loadCommon } = require('../helpers/load-source');

function syncedOperations(syncStore) {
    return Object.keys(syncStore)
        .filter(key => key !== 'vw_meta' && key.indexOf('vw_') === 0)
        .flatMap(key => syncStore[key])
        .map(entry => entry.split(':')[0]);
}

const waitForThrottle = () => new Promise(resolve => setTimeout(resolve, 1100));

describe('syncWatchedVideos() in a context that never loaded the history', () => {
    let ctx;

    beforeEach(() => {
        loadUtil();
        ctx = loadCommon();
    });

    test('a video watched on a directly opened watch page keeps the rest of the history in sync', async () => {
        const now = Date.now();
        const local = {};
        for (let i = 0; i < 50; i++) {
            local['wVIDEO' + String(i).padStart(6, '0')] = now - 10000 - i * 1000;
        }
        browser._setLocalStore(local);
        await waitForThrottle();

        // vid.js onVideoPage(): no loadWatchedVideos() before this
        ctx.watchVideo('NEWVIDEO001');
        const syncedCount = await ctx.syncWatchedVideos();

        const synced = syncedOperations(browser._getSyncStore());
        expect(syncedCount).toBe(51);
        expect(synced).toHaveLength(51);
        expect(synced[0]).toBe('wNEWVIDEO001');
        expect(synced).toContain('wVIDEO000049');
    });

    test('a video watched before the throttle runs out is written with the whole history', async () => {
        const now = Date.now();
        browser._setLocalStore({ 'wVIDEO000001': now - 5000, 'wVIDEO000002': now - 6000 });

        ctx.watchVideo('NEWVIDEO001');
        ctx.syncWatchedVideos(); // throttled: retried by a timer
        await waitForThrottle();
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(syncedOperations(browser._getSyncStore()).sort())
            .toEqual(['wNEWVIDEO001', 'wVIDEO000001', 'wVIDEO000002']);
    });

    test('same-tick calls before the history is loaded share one load and lose nothing', async () => {
        const now = Date.now();
        browser._setLocalStore({ 'wVIDEO000001': now - 5000 });
        await waitForThrottle();

        ctx.watchVideo('NEWVIDEO001');
        const first = ctx.syncWatchedVideos();
        ctx.watchVideo('NEWVIDEO002');
        const second = ctx.syncWatchedVideos();
        await Promise.all([first, second]);

        expect(syncedOperations(browser._getSyncStore()).sort())
            .toEqual(['wNEWVIDEO001', 'wNEWVIDEO002', 'wVIDEO000001']);
    });

    test('old-format local history still loads and syncs without hanging', async () => {
        const now = Date.now();
        browser._setLocalStore({ 'OLDVIDEO001': now - 5000, 'OLDVIDEO002': now - 6000 });
        await waitForThrottle();

        ctx.watchVideo('NEWVIDEO001');
        await ctx.syncWatchedVideos();
        await waitForThrottle();
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(syncedOperations(browser._getSyncStore()).sort())
            .toEqual(['wNEWVIDEO001', 'wOLDVIDEO001', 'wOLDVIDEO002']);
    }, 10000);

    test('nothing is written when the local history cannot be read', async () => {
        browser._setSyncStore({ vw_meta: { version: 2 }, vw_0: ['wVIDEO000001:abc'] });
        await waitForThrottle();

        const get = browser.storage.local.get;
        browser.storage.local.get = (keys, callback) => {
            browser._setLastError('read failed');
            callback(undefined);
            browser._clearLastError();
        };
        try {
            ctx.watchVideo('NEWVIDEO001');
            await expect(ctx.syncWatchedVideos()).rejects.toThrow();
        } finally {
            browser.storage.local.get = get;
        }

        expect(browser._getSyncStore().vw_0).toEqual(['wVIDEO000001:abc']);
    });
});
