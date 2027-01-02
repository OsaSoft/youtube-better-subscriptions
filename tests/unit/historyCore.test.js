/**
 * historyCore.js: the one comparison every merge of the watch history uses, the clear as a lower
 * bound, the times recorded marks get, and what goes into sync storage.
 */

const { loadSource } = require('../helpers/load-source');

const core = loadSource('historyCore.js');

const A = 'AAAAAAAAAAA';
const SEC = 1000;
// "w@100" -> ['wAAAAAAAAAAA', 100000]; "w@100.5" half a second later; "w@-" without a time
function op(text) {
    const [kind, time] = text.split('@');
    return [kind + A, time === '-' ? null : Number(time) * SEC];
}

function permutations(items) {
    if (items.length < 2) {
        return [items];
    }
    return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [item, ...rest]));
}

describe('compareOperations', () => {
    const compare = (a, b) => Math.sign(core.compareOperations({ op: a[0], ts: op(a)[1] }, { op: b[0], ts: op(b)[1] }));

    test.each([
        // the later second wins
        ['w@300', 'n@200', 1],
        ['n@300', 'w@200', 1],
        ['w@300', 'w@200', 1],
        // in the same second "watched", whatever the milliseconds
        ['w@200.1', 'n@200.9', 1],
        ['w@200.9', 'n@200.1', 1],
        // the same operation in the same second: the later one
        ['w@200.9', 'w@200.1', 1],
        ['n@200.9', 'n@200.1', 1],
        ['w@200', 'w@200', 0],
        // without a time: never over one with a time, nor over another without
        ['n@1', 'w@-', 1],
        ['w@1', 'n@-', 1],
        ['w@-', 'n@-', 0],
    ])('%s against %s: %i', (a, b, expected) => {
        expect(compare(a, b)).toBe(expected);
        expect(compare(b, a)).toBe(expected === 0 ? 0 : -expected);
    });
});

describe('the result of a merge doesn\'t depend on the order', () => {
    test.each([
        [['w@100', 'n@200', 'w@300'], 'w@300'],
        [['w@300', 'n@200'], 'w@300'],
        [['n@300', 'w@100', 'w@200'], 'n@300'],
        [['w@200', 'n@200', 'n@100'], 'w@200'],
        [['n@200.9', 'w@200.1', 'n@200.2'], 'w@200.1'],
        [['w@200.1', 'w@200.7', 'n@200.9'], 'w@200.7'],
        [['n@400', 'n@400.5', 'w@399.9'], 'n@400.5'],
        // an entry without a time next to dated ones
        [['w@-', 'n@200', 'w@100'], 'n@200'],
        [['n@-', 'w@200'], 'w@200'],
    ])('%j gives %s', (operations, expected) => {
        for (const order of permutations(operations)) {
            const [operation, time] = op(expected);
            const history = {};
            const entries = order.map(text => ({ operation: op(text)[0], timestamp: op(text)[1] }));
            core.mergeSyncEntries(history, { version: 2, entries }, 0, 5000 * SEC);
            expect({ order, history }).toEqual({ order, history: { [operation]: time } });
        }
    });

    test('an entry without a time is taken for a video that has none, with the time now', () => {
        const entries = [{ operation: 'w' + A, timestamp: null }, { operation: 'nBBBBBBBBBBB', timestamp: null }];
        expect(core.mergeSyncEntries({}, { version: 2, entries }, 0, 9000)).toEqual({ ['w' + A]: 9000, nBBBBBBBBBBB: 9000 });
        // v1: the position is the only order there is
        expect(core.mergeSyncEntries({}, { version: 1, entries }, 0, 9000)).toEqual({ ['w' + A]: 9000, nBBBBBBBBBBB: 8999 });
    });

    test('the keys of storage.local in any order, both operations and the old bare id included', () => {
        const items = [['w' + A, 100 * SEC], ['n' + A, 200 * SEC], [A, 300 * SEC]];
        for (const order of permutations(items)) {
            expect(core.readLocalHistory(Object.fromEntries(order))).toEqual({ ['w' + A]: 300 * SEC });
        }
        expect(core.readLocalHistory(Object.fromEntries(items.slice(0, 2)))).toEqual({ ['n' + A]: 200 * SEC });
    });
});

describe('a clear is a lower bound', () => {
    const CLEAR = 500 * SEC + 400;

    test.each([
        ['well before', 100 * SEC, true],
        ['the second before', 499 * SEC + 999, true],
        ['the same second, before', 500 * SEC, true],
        ['the same second, after', 500 * SEC + 999, true],
        ['the next second', 501 * SEC, false],
        ['without a time', null, true],
    ])('an operation from %s', (label, time, covered) => {
        expect(core.isCovered(time, CLEAR)).toBe(covered);
        // without a clear nothing is
        expect(core.isCovered(time, 0)).toBe(false);
        const merged = core.mergeSyncEntries({}, { version: 2, entries: [{ operation: 'w' + A, timestamp: time }] }, CLEAR, 9000 * SEC);
        expect(Object.keys(merged)).toEqual(covered ? [] : ['w' + A]);
    });

    test('the same goes for storage.local, by its own record of the clear', () => {
        const items = { wBBBBBBBBBBB: 500 * SEC + 999, wCCCCCCCCCCC: 501 * SEC, DDDDDDDDDDD: 1 * SEC, vw_last_cleared: CLEAR };
        expect(core.readLocalHistory(items)).toEqual({ wCCCCCCCCCCC: 501 * SEC });
        expect(core.readLocalHistory(items, 0)).toEqual({ wBBBBBBBBBBB: 500 * SEC + 999, wCCCCCCCCCCC: 501 * SEC, wDDDDDDDDDDD: SEC });
    });

    test('a packed time counts although vw_meta is missing', () => {
        const parsed = core.readSyncHistory({ vw_0: ['w' + A + ':' + (600).toString(36), 'wBBBBBBBBBBB'] });
        expect(parsed).toMatchObject({ version: 1, clearedAt: 0 });
        expect(core.mergeSyncEntries({}, parsed, CLEAR, 9000 * SEC)).toEqual({ ['w' + A]: 600 * SEC });
        expect(core.mergeSyncEntries({}, parsed, 0, 9000 * SEC)).toEqual({ ['w' + A]: 600 * SEC, wBBBBBBBBBBB: 9000 * SEC - 1 });
    });
});

describe('timeToWin: what the user just did wins over what is known', () => {
    const NOW = 700 * SEC + 300;

    test.each([
        ['nothing known', 'w', {}, 0, NOW],
        ['an older opposite', 'n', { w: 100 * SEC }, 0, NOW],
        ['unwatching in the second it was watched', 'n', { w: 700 * SEC + 100 }, 0, 701 * SEC],
        ['watching in the second it was unwatched', 'w', { n: 700 * SEC + 200 }, 0, NOW],
        ['watching after an "unwatched" of the next second', 'w', { n: 701 * SEC }, 0, 701 * SEC],
        ['unwatching a time in the future', 'n', { w: 9000 * SEC + 1 }, 0, 9001 * SEC],
        ['watching a time in the future', 'w', { n: 9000 * SEC + 1 }, 0, 9000 * SEC + 1],
        ['right after a clear', 'w', {}, 700 * SEC + 100, 701 * SEC],
        ['a clear in the future', 'w', {}, 9000 * SEC, 9001 * SEC],
    ])('%s', (label, kind, known, clearedAt, expected) => {
        const history = Object.fromEntries(Object.entries(known).map(([key, time]) => [key + A, time]));
        const time = core.timeToWin(kind + A, NOW, history, clearedAt);

        expect(time).toBe(expected);
        // and it does win, whichever is merged first, also with the whole seconds sync keeps
        for (const [key, knownTime] of Object.entries(history)) {
            const entries = [{ operation: key, timestamp: knownTime }, { operation: kind + A, timestamp: Math.floor(time / SEC) * SEC }];
            for (const order of permutations(entries)) {
                expect(Object.keys(core.mergeSyncEntries({}, { version: 2, entries: order }, clearedAt, NOW))).toEqual([kind + A]);
            }
        }
    });

    test('a hundred reversals in the same moment: the last one stands', () => {
        let history = {};
        for (let i = 0; i < 100; i++) {
            const operation = (i % 2 === 0 ? 'w' : 'n') + A;
            const time = core.timeToWin(operation, NOW, history, 0);
            const merged = { ...history };
            expect(core.mergeOperation(merged, operation, time)).toBe(true);
            expect(Object.keys(merged)).toEqual([operation]);
            history = merged;
        }
    });
});

describe('what goes into sync storage', () => {
    test('the newest first by whole second, then by video id', () => {
        const history = { wBBBBBBBBBBB: 200 * SEC + 1, nAAAAAAAAAAA: 200 * SEC + 900, wCCCCCCCCCCC: 201 * SEC, wDDDDDDDDDDD: 199 * SEC + 999 };
        for (const order of permutations(Object.entries(history))) {
            expect(core.sortNewestFirst(Object.fromEntries(order))).toEqual(['wCCCCCCCCCCC', 'nAAAAAAAAAAA', 'wBBBBBBBBBBB', 'wDDDDDDDDDDD']);
        }
    });

    const history = { wBBBBBBBBBBB: 200 * SEC, wCCCCCCCCCCC: 201 * SEC };
    const build = (meta, budget = 90000) => core.buildSyncBatches(core.sortNewestFirst(history), history, budget, meta);
    const packed = [core.packSyncEntry('wCCCCCCCCCCC', 201 * SEC), core.packSyncEntry('wBBBBBBBBBBB', 200 * SEC)];

    test.each([
        ['the same', { vw_meta: { version: 2 }, vw_0: packed }, true],
        ['split otherwise', { vw_meta: { version: 2 }, vw_0: [packed[1]], vw_1: [packed[0]] }, true],
        ['with other keys next to it', { settings: {}, vw_meta: { version: 2, later: 1 }, vw_0: packed }, true],
        ['one entry missing', { vw_meta: { version: 2 }, vw_0: [packed[0]] }, false],
        ['one entry too many', { vw_meta: { version: 2 }, vw_0: [...packed, 'wDDDDDDDDDDD:1'] }, false],
        ['one entry twice', { vw_meta: { version: 2 }, vw_0: packed, vw_1: [packed[0]] }, false],
        ['another time', { vw_meta: { version: 2 }, vw_0: [packed[0], core.packSyncEntry('wBBBBBBBBBBB', 199 * SEC)] }, false],
        ['no meta', { vw_0: packed }, false],
        ['version 1', { vw_meta: { version: 1 }, vw_0: packed }, false],
        ['a clear this device doesn\'t know', { vw_meta: { version: 2, clearedAt: 5000 }, vw_0: packed }, false],
        ['an empty batch left over', { vw_meta: { version: 2 }, vw_0: packed, vw_1: [] }, false],
        ['a gap in the batches', { vw_meta: { version: 2 }, vw_0: [packed[0]], vw_2: [packed[1]] }, false],
        ['a batch that is no list', { vw_meta: { version: 2 }, vw_0: packed, vw_1: 'x' }, false],
    ])('sync storage up to date: %s', (label, items, expected) => {
        expect(core.isSyncUpToDate(items, build({ version: 2 }).batches)).toBe(expected);
    });

    test('nothing to say needs no write; a clear does', () => {
        const empty = meta => core.buildSyncBatches([], {}, 90000, meta).batches;
        expect(core.isSyncUpToDate({}, empty({ version: 2 }))).toBe(true);
        expect(core.isSyncUpToDate({}, empty({ clearedAt: 5000, version: 2 }))).toBe(false);
        expect(core.isSyncUpToDate({ vw_meta: { version: 2, clearedAt: 5000 } }, empty({ clearedAt: 5000, version: 2 }))).toBe(true);
    });

    test('the batches fit the budget with the clear in vw_meta', () => {
        const many = Object.fromEntries(Array.from({ length: 7000 }, (_, i) => ['w' + String(i).padStart(11, '0'), 1.7e12 + i * SEC]));
        const meta = { clearedAt: 1.6e12, version: 2 };
        for (const budget of [99000, 60000, 8100, 500]) {
            const { batches, droppedCount } = core.buildSyncBatches(core.sortNewestFirst(many), many, budget, meta);
            const bytes = Object.keys(batches).map(key => core.syncItemBytes(key, batches[key]));
            expect(bytes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(budget);
            expect(Math.max(...bytes)).toBeLessThanOrEqual(8192);
            expect(core.syncEntriesOf(batches).length + droppedCount).toBe(7000);
            expect(batches.vw_meta).toEqual(meta);
        }
    });

    test('a newer version of the format is refused; anything odd in vw_meta is read as version 1', () => {
        expect(() => core.readSyncHistory({ vw_meta: { version: 3 }, vw_0: [] })).toThrow(/newer version/);
        for (const meta of ['x', null, 5, {}, { version: '9' }, []]) {
            expect(core.readSyncHistory({ vw_meta: meta })).toMatchObject({ version: 1, clearedAt: 0 });
        }
    });

    test('batches are read in the order of their numbers', () => {
        const items = Object.fromEntries([10, 2, 0, 1].map(i => ['vw_' + i, ['w' + String(i).padStart(11, '0')]]));
        expect(core.readSyncHistory(items).entries.map(entry => Number(entry.operation.slice(1)))).toEqual([0, 1, 2, 10]);
    });

    test('countNotHeld: videos sync lacks, or has an older or losing operation for', () => {
        const local = { wAAAAAAAAAAA: 5900, wBBBBBBBBBBB: 5000, nCCCCCCCCCCC: 5000, nDDDDDDDDDDD: 5000, wEEEEEEEEEEE: 5000 };
        const synced = { wAAAAAAAAAAA: 5000, wBBBBBBBBBBB: 4000, wCCCCCCCCCCC: 4000, wDDDDDDDDDDD: 5000 };
        // A: the same second; D: loses to "watched" of the same second
        expect(core.countNotHeld(local, synced)).toBe(3);
        expect(core.countNotHeld({}, synced)).toBe(0);
    });
});

test('it needs nothing from the page or the browser: a worker can load it', () => {
    const vm = require('vm');
    const fs = require('fs');
    const path = require('path');
    const bare = vm.createContext({});
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../historyCore.js'), 'utf8'), bare);
    expect(vm.runInContext('isVideoId("AAAAAAAAAAA")', bare)).toBe(true);
    // the local keys it names can't be taken for a video
    const keys = vm.runInContext('[CLEAR_SENTINEL_KEY, LOCAL_RESET_KEY, HISTORY_DIRTY_KEY, HISTORY_WRITER_KEY]', bare);
    expect(keys.filter(key => key.length === 11 || key.length === 12)).toEqual([]);
});
