/**
 * Tests for common.js
 * Storage management, settings, and watched videos tracking
 */

const { loadUtil, loadCommon, readBinding } = require('../helpers/load-source');

describe('common.js', () => {
    let commonContext;

    beforeEach(() => {
        // Load dependencies
        loadUtil();
        commonContext = loadCommon();
    });

    describe('syncStorageGet', () => {
        test('returns promise that resolves with sync storage data', async () => {
            browser._setSyncStore({ 'key1': 'value1', 'key2': 'value2' });

            const result = await commonContext.syncStorageGet(['key1']);

            expect(result).toEqual({ 'key1': 'value1' });
        });

        test('returns all data when keys is null', async () => {
            browser._setSyncStore({ 'key1': 'value1', 'key2': 'value2' });

            const result = await commonContext.syncStorageGet(null);

            expect(result).toEqual({ 'key1': 'value1', 'key2': 'value2' });
        });
    });

    // loadWatchedVideos, the writer and more saveVideoOperation cases: see sync.test.js. The history
    // storage.local holds, an operation that lost to a later one of the same video left out:
    const storedHistory = () => commonContext.readLocalHistory(browser._getLocalStore());

    describe('saveVideoOperation', () => {
        test('keeps the first timestamp of an operation it already has', async () => {
            await commonContext.saveVideoOperation('wTESTVIDEO01', 1000);
            await commonContext.saveVideoOperation('wTESTVIDEO01', 2000);

            expect(browser._getLocalStore()['wTESTVIDEO01']).toBe(1000);
        });
    });

    describe('watchVideo', () => {
        test('stores the video as watched', async () => {
            await commonContext.watchVideo('TESTVIDEO01', 1000);

            expect(browser._getLocalStore()).toEqual({ 'wTESTVIDEO01': 1000, vw_dirty: expect.any(String) });
        });
    });

    describe('unwatchVideo', () => {
        test('replaces a watched video with an unwatched one', async () => {
            await commonContext.watchVideo('TESTVIDEO01', 1000);
            await commonContext.unwatchVideo('TESTVIDEO01', 2000);

            expect(storedHistory()).toEqual({ 'nTESTVIDEO01': 2000 });
            expect(readBinding(commonContext, 'watchedVideos')).toEqual({ 'nTESTVIDEO01': 2000 });
        });

        test('watching again afterwards replaces the unwatched one', async () => {
            await commonContext.unwatchVideo('TESTVIDEO01', 1000);
            await commonContext.watchVideo('TESTVIDEO01', 2000);

            expect(storedHistory()).toEqual({ 'wTESTVIDEO01': 2000 });
            expect(readBinding(commonContext, 'watchedVideos')).toEqual({ 'wTESTVIDEO01': 2000 });
        });
    });

    describe('getCurrentPage', () => {
        afterEach(() => window.history.replaceState(null, '', '/'));

        test('returns the path without a trailing slash', () => {
            window.history.replaceState(null, '', '/feed/subscriptions/');
            expect(commonContext.getCurrentPage()).toBe('/feed/subscriptions');
            expect(commonContext.isSubscriptionsPage()).toBe(true);
        });

        test('ignores the query string', () => {
            window.history.replaceState(null, '', '/watch?v=abc12345678');
            expect(commonContext.getCurrentPage()).toBe('/watch');
            expect(commonContext.isSubscriptionsPage()).toBe(false);
        });

        test('is empty on the home page', () => {
            window.history.replaceState(null, '', '/');
            expect(commonContext.getCurrentPage()).toBe('');
        });
    });

    describe('getSyncDiagnostics', () => {
        test('counts videos in sync and on this device, and what is not synced', async () => {
            browser._setSyncStore({
                vw_meta: { version: 2 },
                vw_0: ['waaaaaaaaaaa:1', 'nbbbbbbbbbbb:2'],
                vw_1: ['wccccccccccc:3'],
                settings: {},
            });
            browser._setLocalStore({
                waaaaaaaaaaa: 1000, nbbbbbbbbbbb: 2000, wccccccccccc: 3000, wddddddddddd: 4000, weeeeeeeeeee: 5000,
                settings_cache: {},
            });

            const result = await commonContext.getSyncDiagnostics();

            expect(result.syncVideoCount).toBe(3);
            expect(result.localVideoCount).toBe(5);
            expect(result.watchedCount).toBe(4);
            expect(result.notSynced).toBe(2);
            expect(result.quotaFull).toBe(false);
            expect(result.warning).toContain('2 videos on this device are not in sync storage yet');
            expect(result.syncBytes).toBeGreaterThan(0);
        });

        test('sync having as many videos is not enough: an operation it has an older or losing one for is not synced', async () => {
            browser._setSyncStore({ vw_meta: { version: 2 }, vw_0: ['waaaaaaaaaaa:1', 'wbbbbbbbbbbb:9', 'wccccccccccc:5'] });
            browser._setLocalStore({ naaaaaaaaaaa: 2000, wbbbbbbbbbbb: 9999, wccccccccccc: 8000 });

            const result = await commonContext.getSyncDiagnostics();

            // a: unwatched here later; b: the same second; c: watched again here later
            expect(result).toMatchObject({ syncVideoCount: 3, localVideoCount: 3, watchedCount: 2, notSynced: 2 });
        });

        test('says why the last sync failed, or that it waits for the write limits', async () => {
            browser._setSyncStore({});
            const withError = async error => {
                browser._setLocalStore({ 'history.writer': { error } });
                const { syncError, warning } = await commonContext.getSyncDiagnostics();
                return { syncError, warning };
            };

            expect(await withError(null)).toEqual({ syncError: null, warning: null });
            const failed = { message: 'QUOTA', at: 1, postponed: false };
            expect(await withError(failed)).toEqual({ syncError: failed, warning: 'The last sync failed and will be retried: QUOTA' });
            expect((await withError({ message: 'x', at: 1, postponed: true })).warning).toMatch(/^Not written to sync storage yet/);
        });

        test.each(['sync', 'local'])('a %s storage that can\'t be read is an error, not an empty history', async area => {
            browser.storage[area].get.mockImplementationOnce((keys, callback) => {
                browser._setLastError('read failed');
                callback(undefined);
                browser._clearLastError();
            });

            await expect(commonContext.getSyncDiagnostics()).rejects.toThrow('read failed');
        });

        test('reports everything in sync and a full quota', async () => {
            browser._setSyncStore({ vw_0: ['waaaaaaaaaaa:1'], pad: 'x'.repeat(100000) });
            browser._setLocalStore({ waaaaaaaaaaa: 1000 });

            const result = await commonContext.getSyncDiagnostics();

            expect(result.notSynced).toBe(0);
            expect(result.quotaFull).toBe(true);
            expect(result.warning).toBeNull();
        });
    });

    describe('getSyncCountWarning', () => {
        test('returns null when sync has all local operations', () => {
            expect(commonContext.getSyncCountWarning(0, 26000)).toBeNull();
            expect(commonContext.getSyncCountWarning(0, 100500)).toBeNull();
        });

        test('reports quota limit when sync storage is nearly full', () => {
            const warning = commonContext.getSyncCountWarning(500, 100500);

            expect(warning).toContain("500 videos not synced due to storage quota limit");
        });

        test('quota warning starts at 95% of the sync quota', () => {
            const quotaThreshold = 102400 * 0.95;

            expect(commonContext.getSyncCountWarning(500, quotaThreshold)).toContain("storage quota limit");
            expect(commonContext.getSyncCountWarning(500, quotaThreshold - 1)).not.toContain("quota");
        });

        test('reports pending sync, not quota, when sync storage has room', () => {
            // Device whose sync storage copy is still stale (#271)
            const warning = commonContext.getSyncCountWarning(1000, 4500);

            expect(warning).toContain("1,000 videos on this device are not in sync storage yet");
            expect(warning).toContain("Sync Now");
            expect(warning).not.toContain("quota");
        });
    });
});
