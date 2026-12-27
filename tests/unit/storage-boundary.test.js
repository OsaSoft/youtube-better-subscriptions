/**
 * Only real video ids (11 characters of A-Z a-z 0-9 _ -) reach the watch history: watchVideo() and
 * unwatchVideo() refuse anything else.
 */

const { loadUtil, loadCommon, loadHistoryWriter, readBinding } = require('../helpers/load-source');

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

        expect(await common.watchVideo(value)).toBe(false);
        expect(await common.unwatchVideo(value)).toBe(false);

        // no vw_dirty either: the writer has nothing to do
        expect(browser._getLocalStore()).toEqual({ wBBBBBBBBBBB: 1000 });
        expect(readBinding(common, 'watchedVideos')).toEqual(before);
    });

    test('and nothing of them is synced', async () => {
        const writer = loadHistoryWriter();
        await writer.loadWriterState();
        await common.loadWatchedVideos();
        for (const value of NOT_VIDEO_IDS) {
            await common.watchVideo(value);
        }
        await common.watchVideo('AAAAAAAAAAA');
        await writer.runPass();

        const entries = Object.entries(browser._getSyncStore())
            .filter(([key]) => key !== 'vw_meta')
            .flatMap(([, batch]) => batch)
            .map(entry => entry.split(':')[0]);
        expect(entries).toEqual(['wAAAAAAAAAAA']);
    });

    test('a video id is stored as before', async () => {
        await common.watchVideo('AAAAAAAAAAA', 1000);
        await common.unwatchVideo('BBBBBBBBBBB', 2000);
        expect(browser._getLocalStore()).toEqual({ wAAAAAAAAAAA: 1000, nBBBBBBBBBBB: 2000, vw_dirty: expect.any(String) });
    });
});
