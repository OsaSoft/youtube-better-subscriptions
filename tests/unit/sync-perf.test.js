/**
 * #172: long blocking work around sync storage. buildSyncBatches() makes the same batches as the
 * quadratic loop it replaced. What a mark costs the open tabs and the writer: tests/harness/history.
 */

const { loadUtil, loadCommon } = require('../helpers/load-source');

// The batching loop before #172, verbatim apart from being wrapped in a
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

// A history like watchedVideos, sorted newest first. Timestamps of
// different magnitudes give entries of different lengths, and a few ids have characters JSON escapes
// (buildSyncBatches() doesn't rely on valid ids).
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
