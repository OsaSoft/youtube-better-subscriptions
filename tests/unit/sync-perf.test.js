/**
 * #172: long blocking work around sync storage.
 * - buildSyncBatches() makes the same batches as the quadratic loop it replaced
 * - storage.onChanged reloads the watch history only for watch history changes that aren't this
 *   context's own write
 * - calls to syncWatchedVideos() made while a write is in progress share one write
 */

const { loadUtil, loadCommon } = require('../helpers/load-source');

// The batching loop of syncWatchedVideos() before #172, verbatim apart from being wrapped in a
// function. It is the oracle buildSyncBatches() must match exactly.
function oldBuildSyncBatches(sortedVideoOperations, watchedVideos, historyBudget, ctx) {
    const { SYNC_META_KEY, SYNC_FORMAT_VERSION, VIDEO_WATCH_KEY, packSyncEntry } = ctx;
    const batches = { [SYNC_META_KEY]: { version: SYNC_FORMAT_VERSION } };
    let currentBatch = [];
    let batchCount = 0;
    let droppedCount = 0;

    for (const videoOperation of sortedVideoOperations) {
        const batchKey = VIDEO_WATCH_KEY + batchCount;
        const packedEntry = packSyncEntry(videoOperation, watchedVideos[videoOperation]);

        const potentialBatch = [...currentBatch, packedEntry];
        const potentialBatchSize = JSON.stringify({
            [batchKey]: potentialBatch
        }).length;

        if (JSON.stringify({
            ...batches,
            [batchKey]: potentialBatch
        }).length > historyBudget) {
            // quota exhausted, count remaining as dropped
            const syncedSoFar = Object.values(batches)
                .filter(v => Array.isArray(v))
                .reduce((sum, b) => sum + b.length, 0);
            droppedCount = sortedVideoOperations.length - syncedSoFar - currentBatch.length;
            break;
        }

        // theoretical max size is 8192, but it's safer to have some margin
        if (potentialBatchSize >= 8000) {
            batches[batchKey] = currentBatch;
            batchCount++;
            currentBatch = [];
        }

        currentBatch.push(packedEntry);
    }
    if (currentBatch.length > 0) {
        batches[VIDEO_WATCH_KEY + batchCount] = currentBatch;
    }
    return { batches, droppedCount };
}

// Deterministic PRNG (mulberry32), so a failure can be reproduced
function prng(seed) {
    return () => {
        seed |= 0;
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// A history like watchedVideos, sorted newest first as syncWatchedVideos() sorts it. Timestamps of
// different magnitudes give entries of different lengths, and a few ids have characters JSON escapes
// (isVideoKey() only checks the length and the first character).
function randomHistory(random, count, oddRate = 0.03) {
    const timestamps = {};
    for (let i = 0; i < count; i++) {
        let id = '';
        for (let c = 0; c < 11; c++) {
            id += ID_CHARS[Math.floor(random() * ID_CHARS.length)];
        }
        const odd = random() / oddRate;
        if (odd < 1 / 3) {
            id = id.slice(0, 5) + '"' + id.slice(6);
        } else if (odd < 2 / 3) {
            id = id.slice(0, 5) + '\\' + id.slice(6);
        } else if (odd < 1) {
            id = id.slice(0, 5) + 'é' + id.slice(6);
        }
        const magnitude = random();
        const ms = magnitude < 0.05 ? Math.floor(random() * 1e6)
            : magnitude < 0.15 ? Math.floor(random() * 1e10)
                : 1.6e12 + Math.floor(random() * 2e11);
        timestamps[(random() < 0.9 ? 'w' : 'n') + id] = ms;
    }
    const sorted = Object.keys(timestamps).sort((a, b) => timestamps[b] - timestamps[a]);
    return { sorted, timestamps };
}

describe('buildSyncBatches matches the batching it replaced', () => {
    let ctx;
    const HUGE = 1e9;

    beforeEach(() => {
        loadUtil();
        const context = loadCommon();
        ctx = {
            buildSyncBatches: context.buildSyncBatches,
            packSyncEntry: context.packSyncEntry,
            SYNC_META_KEY: global.SYNC_META_KEY,
            SYNC_FORMAT_VERSION: global.SYNC_FORMAT_VERSION,
            VIDEO_WATCH_KEY: global.VIDEO_WATCH_KEY,
        };
    });

    function expectSame({ sorted, timestamps }, budget) {
        const expected = oldBuildSyncBatches(sorted, timestamps, budget, ctx);
        const actual = ctx.buildSyncBatches(sorted, timestamps, budget);
        // stringified, so key order (what gets written) is compared too
        expect(JSON.stringify(actual.batches)).toBe(JSON.stringify(expected.batches));
        expect(actual.droppedCount).toBe(expected.droppedCount);
        return expected;
    }

    test('random histories, with and without hitting the budget', () => {
        const random = prng(172);
        for (let i = 0; i < 150; i++) {
            const history = randomHistory(random, Math.floor(random() * 1500));
            const budget = [HUGE, 98000, 30000, 8000, 500, 60, 0][Math.floor(random() * 7)];
            expectSame(history, budget);
        }
    });

    test('histories full of characters JSON escapes', () => {
        const random = prng(34);
        for (let i = 0; i < 40; i++) {
            const history = randomHistory(random, 300 + Math.floor(random() * 1200), 0.5);
            expectSame(history, [1e9, 30000, 20000 + Math.floor(random() * 5000)][i % 3]);
        }
    });

    test('long histories past ten batches and the real quota', () => {
        const random = prng(271);
        for (const count of [4090, 4600, 6500]) {
            const history = randomHistory(random, count);
            const unlimited = expectSame(history, HUGE);
            expect(Object.keys(unlimited.batches).length).toBeGreaterThan(11); // vw_10 and up
            const limited = expectSame(history, 98000 - 1024);
            if (count > 5000) {
                expect(limited.droppedCount).toBeGreaterThan(0);
            }
        }
    });

    test('budgets a few characters either side of where each entry stops fitting', () => {
        const random = prng(9);
        for (let h = 0; h < 4; h++) {
            const history = randomHistory(random, 400 + Math.floor(random() * 800));
            for (let s = 0; s < 12; s++) {
                const k = 1 + Math.floor(random() * history.sorted.length);
                // the JSON size with k entries: about where the k-th entry's budget check sits
                const size = JSON.stringify(
                    oldBuildSyncBatches(history.sorted.slice(0, k), history.timestamps, HUGE, ctx).batches
                ).length;
                for (let d = -3; d <= 3; d++) {
                    expectSame(history, size + d);
                }
            }
        }
    });

    test('batches end exactly on both sides of the 8000 limit', () => {
        // the random histories above must include flushes at exactly 8000 and batches of exactly 7999
        const random = prng(8000);
        const flushSizes = new Set();
        const batchSizes = new Set();
        for (let i = 0; i < 200; i++) {
            const history = randomHistory(random, 400 + Math.floor(random() * 400));
            const { batches } = expectSame(history, HUGE);
            const keys = Object.keys(batches).filter(key => key !== ctx.SYNC_META_KEY);
            for (let b = 0; b + 1 < keys.length; b++) {
                const batch = batches[keys[b]];
                batchSizes.add(JSON.stringify({ [keys[b]]: batch }).length);
                flushSizes.add(JSON.stringify({ [keys[b]]: [...batch, batches[keys[b + 1]][0]] }).length);
            }
        }
        expect(flushSizes.has(8000)).toBe(true);
        expect(flushSizes.has(8001)).toBe(true);
        expect(batchSizes.has(7999)).toBe(true);
    });

    test('empty history and a budget too small for one entry', () => {
        expectSame({ sorted: [], timestamps: {} }, HUGE);
        const one = { sorted: ['wABCDEFGHIJK'], timestamps: { wABCDEFGHIJK: 1.7e12 } };
        const result = expectSame(one, 10);
        expect(result.droppedCount).toBe(1);
        expect(Object.keys(result.batches)).toEqual([ctx.SYNC_META_KEY]);
    });
});

describe('storage.onChanged reloads the watch history only when needed', () => {
    let tab;

    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    // full reloads: loadWatchedVideos() reads all of storage.local
    const reloads = () => browser.storage.local.get.mock.calls.filter(call => call[0] === null).length;
    const listenerOf = () => browser.storage.onChanged.addListener.mock.calls[0][0];

    async function syncNow(context) {
        vmSet(context, 'lastSyncUpdate = 0');
        return context.syncWatchedVideos();
    }

    function vmSet(context, code) {
        require('vm').runInContext(code, context);
    }

    function known(context, key) {
        return require('vm').runInContext('watchedVideos', context)[key];
    }

    beforeEach(async () => {
        loadUtil();
        browser._setLocalStore({ wVIDEO000001: 1.7e12, wVIDEO000002: 1.7e12 - 1000 });
        browser._setSyncStore({ settings: { a: 1 } });
        tab = loadCommon();
        await tab.loadWatchedVideos();
        await syncNow(tab);
        await settle();
        browser.storage.local.get.mockClear();
    });

    test("this tab's own write doesn't reload", async () => {
        tab.watchVideo('VIDEO000003');
        await syncNow(tab);
        await settle();

        expect(browser._getSyncStore().vw_0.some(e => e.startsWith('wVIDEO000003:'))).toBe(true);
        expect(reloads()).toBe(0);
    });

    test("settings and channel exception changes don't reload", async () => {
        browser.storage.sync.set({ settings: { a: 2 } });
        browser.storage.sync.set({ channel_exceptions: ['@someone'] });
        await settle();

        expect(reloads()).toBe(0);
    });

    test("another device's history reloads and merges", async () => {
        const otherDevice = [tab.packSyncEntry('wOTHER000001', 1.8e12), ...browser._getSyncStore().vw_0];
        browser.storage.sync.set({ vw_0: otherDevice });
        await settle();

        expect(reloads()).toBe(1);
        expect(known(tab, 'wOTHER000001')).toBe(1.8e12);
    });

    test("another tab's write reloads this tab", async () => {
        const otherTab = loadCommon();
        await otherTab.loadWatchedVideos();
        await settle();
        browser.storage.local.get.mockClear();

        otherTab.watchVideo('VIDEO000004');
        await syncNow(otherTab);
        await settle();

        // the other tab skips its own write, this one reloads it
        expect(reloads()).toBe(1);
        expect(typeof known(tab, 'wVIDEO000004')).toBe('number');
    });

    test('a new vw_meta or a batch removed by someone else reloads', async () => {
        listenerOf()({ vw_meta: { newValue: { version: 2, foo: 1 } } }, 'sync');
        listenerOf()({ vw_0: { oldValue: ['x'] } }, 'sync');
        await settle();

        expect(reloads()).toBe(2);
    });

    test('the removal of an old batch by our own write does not reload', async () => {
        // two batches in sync storage, so our write empties and removes vw_1
        browser._getSyncStore().vw_1 = ['wSTALE000001:1'];
        await syncNow(tab);
        await settle();
        browser.storage.local.get.mockClear();

        // the mock doesn't notify removals: deliver it as the browser would
        listenerOf()({ vw_1: { oldValue: [] } }, 'sync');
        await settle();

        expect(browser._getSyncStore().vw_1).toBeUndefined();
        expect(reloads()).toBe(0);
    });

    test('a clear from the settings page reloads and clears this tab', async () => {
        const clearedAt = Date.now();
        browser.storage.sync.remove('vw_0');
        browser.storage.sync.set({ vw_meta: { version: 2, clearedAt } });
        await settle();

        expect(reloads()).toBe(1);
        expect(known(tab, 'wVIDEO000001')).toBeUndefined();
        expect(browser._getLocalStore().wVIDEO000001).toBeUndefined();
    });

    test('a clear reloads even when it looks like our own write', async () => {
        // The clear reached sync storage before this tab wrote, so the write copied clearedAt into
        // vw_meta, and the settings page's change now looks identical to our own write
        const clearedAt = Date.now();
        const meta = { version: 2, clearedAt };
        browser._getSyncStore().vw_meta = meta;
        vmSet(tab, 'ownSyncWrites = ' + JSON.stringify({ vw_meta: JSON.stringify(meta) }));

        listenerOf()({ vw_meta: { newValue: meta } }, 'sync');
        await settle();

        expect(reloads()).toBe(1);
        expect(browser._getLocalStore().vw_last_cleared).toBe(clearedAt);
    });

    test('our own write carrying a clear we have not applied yet reloads', async () => {
        const clearedAt = Date.now();
        browser._getSyncStore().vw_meta = { version: 2, clearedAt };

        await syncNow(tab);
        await settle();

        expect(reloads()).toBe(1);
        expect(browser._getLocalStore().vw_last_cleared).toBe(clearedAt);

        // once applied, the same change is ours again
        listenerOf()({ vw_meta: { newValue: { version: 2, clearedAt } } }, 'sync');
        await settle();
        expect(reloads()).toBe(1);
    });

    test('a change matching a failed write reloads', async () => {
        tab.watchVideo('VIDEO000005');
        browser.storage.sync.set.mockImplementationOnce((items, callback) => {
            browser._setLastError('QUOTA_BYTES quota exceeded');
            callback();
            browser._clearLastError();
        });
        vmSet(tab, 'lastSyncUpdate = 0');
        await expect(tab.syncWatchedVideos()).rejects.toThrow('QUOTA_BYTES');

        // a write we tried that didn't happen can't be told apart from someone else's
        const vw0 = JSON.parse(JSON.stringify(browser._getSyncStore().vw_0));
        vw0.unshift(tab.packSyncEntry('wVIDEO000005', 1));
        listenerOf()({ vw_0: { newValue: vw0 } }, 'sync');
        await settle();

        expect(reloads()).toBe(1);
    });
});

describe('syncWatchedVideos() calls during a write share it', () => {
    let tab;
    const vm = require('vm');

    beforeEach(async () => {
        loadUtil();
        browser._setLocalStore({ wVIDEO000001: 1.7e12 });
        tab = loadCommon();
        await tab.loadWatchedVideos();
        vm.runInContext('lastSyncUpdate = 0', tab);
    });

    const syncedOps = () => Object.keys(browser._getSyncStore())
        .filter(key => /^vw_\d+$/.test(key))
        .flatMap(key => browser._getSyncStore()[key]);

    test('"Mark all as watched": 30 calls in one tick make one write with all 30', async () => {
        const calls = [];
        for (let i = 0; i < 30; i++) {
            tab.watchVideo('MARK' + String(i).padStart(7, '0'));
            calls.push(tab.syncWatchedVideos());
        }
        const results = await Promise.all(calls);

        expect(browser.storage.sync.set).toHaveBeenCalledTimes(1);
        expect(syncedOps().length).toBe(31);
        // every caller gets the synced count, as an awaited caller (the settings page) expects
        expect(results.every(count => count === 31)).toBe(true);

        await new Promise(resolve => setTimeout(resolve, 1100));
        expect(browser.storage.sync.set).toHaveBeenCalledTimes(1);
    });

    test('a call after the write read the history syncs again once the throttle allows', async () => {
        let finishWrite;
        const realSet = browser.storage.sync.set.getMockImplementation();
        browser.storage.sync.set.mockImplementationOnce((items, callback) => {
            finishWrite = () => realSet(items, callback);
        });

        const first = tab.syncWatchedVideos();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(finishWrite).toBeDefined(); // the write is under way, its history already read

        tab.watchVideo('LATE0000001');
        tab.watchVideo('LATE0000002');
        const second = tab.syncWatchedVideos();
        const third = tab.syncWatchedVideos();
        expect(third).toBe(second);
        finishWrite();
        await first;
        await second;
        expect(browser.storage.sync.set).toHaveBeenCalledTimes(1);
        expect(syncedOps().some(e => e.startsWith('wLATE0000001:'))).toBe(false);

        // the queued call hits the throttle and writes when it allows
        await new Promise(resolve => setTimeout(resolve, 1100));
        expect(browser.storage.sync.set).toHaveBeenCalledTimes(2);
        expect(syncedOps().filter(e => e.startsWith('wLATE')).length).toBe(2);
    });

    test('calls made before a failed write read the history get its error', async () => {
        browser.storage.sync.set.mockImplementationOnce((items, callback) => {
            browser._setLastError('QUOTA_BYTES quota exceeded');
            callback();
            browser._clearLastError();
        });

        const first = tab.syncWatchedVideos();
        const second = tab.syncWatchedVideos();

        await expect(first).rejects.toThrow('QUOTA_BYTES');
        await expect(second).rejects.toThrow('QUOTA_BYTES');
        expect(browser.storage.sync.set).toHaveBeenCalledTimes(1);

        // the next call after a failure writes right away: the throttle counts successful writes
        await expect(tab.syncWatchedVideos()).resolves.toBe(1);
    });
});
