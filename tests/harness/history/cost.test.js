/**
 * What the watch history costs: storage calls, writes to storage.sync over time, work in the tabs.
 * Numbers in the names: the acceptance criteria of the change. The times are in
 * tools/bench/sync-storage.js.
 */

const {
    createWorld, SECOND, HOUR, T0, MINUTE, SYNCED, vid, localHistory, packed, syncOf, historyOf, syncHistory, syncOperations,
    memoryHistory, openFeed, openWatchPage, mark, syncCalls, localCalls, lastOpId, expectSameEverywhere,
} = require('./helpers');

const [ONE, TWO] = ['testVid_001', 'testVid_006'];

describe('storage calls', () => {
    // #15
    test.each([1, 100, 4000])('taking in %i entries of another device costs the same few calls', async count => {
        const local = localHistory(20);
        const news = localHistory(count, { start: 1000, newest: T0 - 30 * HOUR });
        // half of them replace an operation of this device
        const replaced = Object.fromEntries(Object.keys(news).filter((key, i) => i % 2).map(key => ['n' + key.slice(1), 5000]));
        const world = createWorld({ background: true, local: { ...local, ...replaced }, sync: syncOf({ ...local, ...replaced }, { perBatch: 300 }) });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const since = lastOpId(world);

        const { vw_meta, ...batches } = syncOf({ ...local, ...news }, { perBatch: 300 });
        world.storage.remoteChange({ set: batches });
        await world.advance(SYNCED);

        expect(vw_meta).toEqual({ version: 2 });
        expectSameEverywhere(world, [tab], { ...local, ...news });
        const calls = localCalls(world, 'background', since);
        expect(calls.set).toBeLessThanOrEqual(2);
        expect(calls.remove || 0).toBeLessThanOrEqual(1);
        expect(calls.get).toBeLessThanOrEqual(2);
        // the tab takes it from the change events
        expect(localCalls(world, 'tab', since)).toEqual({});
    });

    // #15
    test('"Mark all" and its Undo: one write of the page each, and one sync set each', async () => {
        const world = createWorld({ background: true });
        const tab = await openFeed(world, 'tab');
        const other = await openFeed(world, 'other');
        await world.advance(SYNCED);

        for (const [step, kind] of [[() => tab.window.markAllAsWatched(), 'w'], [() => tab.click('#osasoft-better-subscriptions_mark-all-undo'), 'n']]) {
            const since = lastOpId(world);
            step();
            await world.advance(SYNCED);
            const now = historyOf(world.storage.local);
            expect(Object.keys(now).length).toBeGreaterThan(5);
            expect(Object.keys(now).every(key => key[0] === kind)).toBe(true);
            expectSameEverywhere(world, [tab, other], now);
            expect(localCalls(world, 'tab', since)).toEqual({ set: 1 });
            expect(localCalls(world, 'other', since)).toEqual({});
            const { get, set, remove = 0 } = localCalls(world, 'background', since);
            expect(get + set + remove).toBeLessThan(8);
            expect(syncCalls(world).filter(op => op.id > since).map(op => op.method)).toEqual(['set']);
        }
    });

    // #17
    test('a mark in one tab: no tab reads the history again, all know it at once', async () => {
        const local = localHistory(4090);
        const world = createWorld({ background: true, local, sync: syncOf(local, { perBatch: 400 }) });
        const tabs = [];
        for (const name of ['a', 'b', 'c']) {
            tabs.push(await openFeed(world, name));
        }
        await world.advance(SYNCED);
        const since = lastOpId(world);

        mark(tabs[0], ONE);
        await world.settle();
        tabs.forEach(tab => expect(memoryHistory(tab)).toHaveProperty('w' + ONE));
        await world.advance(SYNCED);
        // a setting and a channel exception saved elsewhere cost the history nothing either
        const settled = lastOpId(world);
        world.storage.remoteChange({ set: { channel_exceptions: ['@someone'] } });
        await world.advance(SYNCED);

        expect(tabs.map(tab => localCalls(world, tab.name, since))).toEqual([{ set: 1 }, {}, {}]);
        expect(tabs.map(tab => world.storage.ops({ context: tab.name, area: 'sync', key: null }))).toEqual([[], [], []]);
        expect(world.storage.ops({ context: 'background' }).filter(op => op.id > settled)).toEqual([]);
        expect(syncOperations(world.storage.sync)).toHaveLength(4091);
    });

    test('the writer\'s own change of storage.sync doesn\'t start another pass; one of another device does', async () => {
        for (const eventsPerKey of [false, true]) {
            const world = createWorld({ background: true, eventsPerKey, local: localHistory(5), sync: { ...syncOf(localHistory(5)), vw_1: [] } });
            const reads = () => world.storage.ops({ context: 'background', area: 'sync', method: 'get' }).length;
            // the read of the pass, and the one that checks its write
            await world.advance(20 * SECOND);
            expect(reads()).toBe(2);
            expect(syncCalls(world).map(op => op.method)).toEqual(['remove']);

            world.storage.remoteChange({ set: { vw_meta: { version: 2, more: 1 } } });
            await world.advance(20 * SECOND);
            expect(reads()).toBe(3);
        }
    });

    test('marks made while the writer writes go into the next pass, together', async () => {
        const world = createWorld({ background: true });
        const page = await openWatchPage(world, ONE);
        const write = world.storage.hold({ context: 'background', area: 'sync', method: 'set' });
        await world.advance(SYNCED);
        expect(write.held).toHaveLength(1);
        for (let i = 0; i < 30; i++) {
            page.window.watchVideo(vid(i));
            await world.advance(100);
        }
        write.release();
        await world.advance(SYNCED);
        expect(syncOperations(world.storage.sync)).toHaveLength(31);
        expect(syncCalls(world)).toHaveLength(2);
    });
});

describe('the write budget', () => {
    // The most calls in any `span` ms
    function mostWithin(calls, span) {
        let most = 0;
        let first = 0;
        for (let last = 0; last < calls.length; last++) {
            while (calls[last].at - calls[first].at >= span) {
                first++;
            }
            most = Math.max(most, last - first + 1);
        }
        return most;
    }

    // #16
    test('an isolated mark reaches sync within 5 s, also right after another one', async () => {
        const world = createWorld({ background: true });
        const page = await openWatchPage(world, ONE);
        await world.advance(MINUTE);
        for (const wait of [MINUTE, 100, 400, 900, 2900]) {
            await world.advance(wait);
            const videoId = vid(world.now() % 1000000);
            page.window.watchVideo(videoId);
            await world.advance(5 * SECOND);
            expect(syncOperations(world.storage.sync)).toContain('w' + videoId);
        }
    });

    // #16: three tabs, a mark a second each, for 70 minutes. Over 200 videos, so that the size of the
    // history is not what is measured. Some writes fail, and some times an old batch has to go.
    test('three tabs marking once a second each for 70 minutes', async () => {
        const history = localHistory(250);
        const world = createWorld({ background: true, local: history, sync: syncOf(history, { perBatch: 100 }) });
        const tabs = [];
        for (let i = 0; i < 3; i++) {
            tabs.push(await openWatchPage(world, vid(900 + i)));
        }
        await world.advance(SYNCED);
        const start = world.now();
        for (let second = 0; second < 70 * 60; second++) {
            tabs.forEach((tab, i) => {
                const n = (second * 3 + i) % 200;
                tab.window[Math.floor(second / 67) % 2 ? 'watchVideo' : 'unwatchVideo'](vid(n));
            });
            if (second % 600 === 300) {
                world.storage.fail({ context: 'background', area: 'sync', method: 'set' }, 'Hiccup');
            }
            if (second % 5 === 0) {
                // a batch somebody left over: a remove in addition
                world.storage.seed('sync', { vw_9: [] });
            }
            await world.advance(SECOND);
        }

        const calls = syncCalls(world).filter(op => op.at >= start);
        expect(calls.filter(op => op.error !== null).map(op => op.error)).toEqual(Array(7).fill('Hiccup'));
        expect(calls.some(op => op.method === 'remove')).toBe(true);
        expect(mostWithin(calls, MINUTE)).toBeLessThanOrEqual(100);
        expect(mostWithin(calls, HOUR)).toBeLessThanOrEqual(1500);
        // at least 3 s apart: the limit above is not what holds it back
        const sets = calls.filter(op => op.method === 'set').map(op => op.at);
        expect(Math.min(...sets.slice(1).map((at, i) => at - sets[i]))).toBeGreaterThanOrEqual(3 * SECOND);
        // and it is not that nothing was written
        expect(calls.length).toBeGreaterThan(1000);
        await world.advance(20 * MINUTE);
        expectSameEverywhere(world, [], historyOf(world.storage.local));
    }, 120000);

    // #16: the counters survive the background
    test('a background restarted all the time keeps to the budget', async () => {
        const world = createWorld({ background: true });
        const page = await openWatchPage(world, ONE);
        for (let i = 0; i < 400; i++) {
            page.window[i % 2 ? 'unwatchVideo' : 'watchVideo'](vid(1));
            await world.advance(400);
            world.stopBackground();
        }
        await world.advance(3 * MINUTE);

        const calls = syncCalls(world);
        expect(calls.length).toBeGreaterThan(90);
        expect(mostWithin(calls, MINUTE)).toBeLessThanOrEqual(90);
        expect(calls.every(op => op.error === null)).toBe(true);
        expectSameEverywhere(world, [], historyOf(world.storage.local));
    });

    // #16, #13: the browser's own limit, used up by something else
    test('a rate-limit error of the browser is waited out without a new mark', async () => {
        const world = createWorld({ background: true });
        const page = await openWatchPage(world, ONE);
        const settings = world.openBlank('settings');
        for (let i = 0; i < 120; i++) {
            settings.api.storage.sync.set({ other: i });
        }
        await world.settle();
        await world.advance(SYNCED);
        expect(syncOperations(world.storage.sync)).toEqual([]);
        expect(world.storage.local['history.writer'].error.message).toBe('This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.');

        page.close();
        await world.advance(3 * MINUTE);
        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE]);
        expect(world.storage.local['history.writer'].error).toBeNull();
    });
});

test('a mark\'s second is what sync keeps of its time', async () => {
    const world = createWorld({ background: true });
    const tab = await openFeed(world, 'tab');
    await world.advance(1234);
    mark(tab, TWO);
    await world.advance(SYNCED);
    expect(world.storage.sync.vw_0).toEqual([packed('w' + TWO, T0 + 1234)]);
    expect(syncHistory(world.storage.sync)).toEqual({ ['w' + TWO]: T0 + 1000 });
});
