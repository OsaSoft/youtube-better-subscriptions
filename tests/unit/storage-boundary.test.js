/**
 * Only real video ids (11 characters of A-Z a-z 0-9 _ -) reach the watch history: watchVideo() and
 * unwatchVideo() refuse anything else. Imports and sync merges go through saveVideoOperation() and
 * are unchanged (sync.test.js, destructive-history.test.js).
 */

const { loadUtil, loadCommon, readBinding } = require('../helpers/load-source');

const NOT_VIDEO_IDS = [
    null,
    undefined,
    '',
    'shorts',
    'subscriptions',
    'LL',
    'AAAAAAAAAAA?feature=share',
    'AAAAAAAAAAAA',
    'AAAAAAAAAA',
    'AAAAAAAAA+A',
    12345678901,
    ['AAAAAAAAAAA'],
    { toString: () => 'AAAAAAAAAAA' },
];

describe('the watch history takes video ids only (criterion 14)', () => {
    let common;

    beforeEach(() => {
        loadUtil();
        common = loadCommon();
    });

    test('isVideoId', () => {
        expect(common.isVideoId('AAAAAAAAAAA')).toBe(true);
        expect(common.isVideoId('a-_0Zz9-_Aa')).toBe(true);
        for (const value of NOT_VIDEO_IDS) {
            expect(common.isVideoId(value)).toBe(false);
        }
    });

    test.each(NOT_VIDEO_IDS.map(value => [value]))('watchVideo(%p) and unwatchVideo(%p) store nothing', async value => {
        browser._setLocalStore({ wBBBBBBBBBBB: 1000 });
        await common.loadWatchedVideos();
        const before = { ...readBinding(common, 'watchedVideos') };

        await common.watchVideo(value);
        common.unwatchVideo(value);

        expect(browser._getLocalStore()).toEqual({ wBBBBBBBBBBB: 1000 });
        expect(readBinding(common, 'watchedVideos')).toEqual(before);
    });

    test('and nothing of them is synced', async () => {
        await common.loadWatchedVideos();
        for (const value of NOT_VIDEO_IDS) {
            await common.watchVideo(value);
        }
        await common.watchVideo('AAAAAAAAAAA');
        // the sync throttle
        await new Promise(resolve => setTimeout(resolve, 1100));
        await common.syncWatchedVideos();

        const entries = Object.entries(browser._getSyncStore())
            .filter(([key]) => key !== 'vw_meta')
            .flatMap(([, batch]) => batch)
            .map(entry => entry.split(':')[0]);
        expect(entries).toEqual(['wAAAAAAAAAAA']);
    });

    test.each(NOT_VIDEO_IDS.map(value => [value]))('watchVideo(%p) and unwatchVideo(%p) followed by a sync change nothing in sync storage', async value => {
        await common.loadWatchedVideos();
        await new Promise(resolve => setTimeout(resolve, 1100));
        await common.syncWatchedVideos();
        const synced = JSON.stringify(browser._getSyncStore());

        await common.watchVideo(value);
        common.unwatchVideo(value);
        await new Promise(resolve => setTimeout(resolve, 1100));
        await common.syncWatchedVideos();

        // a sync rewrites what it had: nothing new in it
        expect(JSON.stringify(browser._getSyncStore())).toBe(synced);
    });

    test('a video id is stored as before', async () => {
        await common.watchVideo('AAAAAAAAAAA', 1000);
        common.unwatchVideo('BBBBBBBBBBB', 2000);
        expect(browser._getLocalStore()).toEqual({ wAAAAAAAAAAA: 1000, nBBBBBBBBBBB: 2000 });
    });
});
