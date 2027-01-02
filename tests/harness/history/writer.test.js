/**
 * The single writer of the watch history at work: marks from several pages, merging before writing,
 * clears, the first run after the update. Numbers in the names: the acceptance criteria of the change.
 *
 * That only the background writes the history to sync (criterion 1) is checked after every harness
 * test (../setup.js).
 */

const {
    createWorld, SECOND, HOUR, T0, SYNCED, WRITER, FEED, vid, localHistory, packed, syncOf, historyOf, syncHistory,
    syncOperations, memoryHistory, card, isHidden, background, openFeed, openWatchPage, mark, unmark, syncCalls,
    lastOpId, expectSameEverywhere,
} = require('./helpers');

const [ONE, TWO, THREE] = ['testVid_001', 'testVid_006', 'testVid_007'];
const SHOW_WATCHED = { settings: { 'settings.hide.watched.default': false } };

describe('two tabs', () => {
    // #2
    test.each(['events-first', 'answer-first'])('marking different videos at the same moment both reach sync with one write (%s)', async order => {
        const world = createWorld({ background: true, order });
        const tabA = await openFeed(world, 'tabA');
        const tabB = await openFeed(world, 'tabB');
        await world.advance(SYNCED);

        mark(tabA, ONE);
        mark(tabB, TWO);
        await world.advance(SYNCED);

        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE, 'w' + TWO]);
        expect(syncCalls(world).map(op => [op.context, op.method, op.error])).toEqual([['background', 'set', null]]);
        expectSameEverywhere(world, [tabA, tabB], historyOf(world.storage.local));
    });

    // #2: opposite marks of one video, whichever reaches storage first, however the events come
    const orders = ['events-first', 'answer-first'].flatMap(order => [false, true].flatMap(eventsPerKey =>
        ['tabA', 'tabB'].map(first => [order, eventsPerKey, first])));
    test.each(orders)('opposite marks of one video end with one winner everywhere (%s, one event per key: %s, first: %s)', async (order, eventsPerKey, first) => {
        const known = { ['w' + ONE]: T0 - HOUR, ['w' + TWO]: T0 - HOUR };
        const world = createWorld({ background: true, order, eventsPerKey, local: known, sync: { ...syncOf(known), ...SHOW_WATCHED } });
        const tabA = await openFeed(world, 'tabA');
        const tabB = await openFeed(world, 'tabB');
        await world.advance(SYNCED + 300);

        // A unwatches it, and B, which has not heard of that, unwatches and watches it again
        const writes = {
            tabA: world.storage.hold({ context: 'tabA', area: 'local', method: 'set' }),
            tabB: world.storage.hold({ context: 'tabB', area: 'local', method: 'set' }),
        };
        unmark(tabA, ONE);
        unmark(tabB, ONE);
        mark(tabB, ONE);
        await world.settle();
        writes[first].release();
        await world.settle();
        writes[first === 'tabA' ? 'tabB' : 'tabA'].release();
        await world.advance(2 * SYNCED);

        const winner = { ['w' + ONE]: world.storage.local['w' + ONE], ['w' + TWO]: T0 - HOUR };
        expect(winner['w' + ONE]).toBeGreaterThanOrEqual(T0);
        expectSameEverywhere(world, [tabA, tabB], winner);
    });

    // #2
    test('a video with both operations in storage, and a removal that fails: still one winner', async () => {
        const both = { ['w' + ONE]: T0 - 2 * HOUR, ['n' + ONE]: T0 - HOUR, ['n' + TWO]: T0 - 2 * HOUR, ['w' + TWO]: T0 - HOUR };
        const world = createWorld({ background: true, local: both, sync: SHOW_WATCHED });
        world.storage.fail({ context: 'background', area: 'local', method: 'remove' }, 'Disk error');
        const tab = await openFeed(world, 'tab');
        const winners = { ['n' + ONE]: T0 - HOUR, ['w' + TWO]: T0 - HOUR };
        await world.advance(SECOND);
        // the page takes the winners from the start
        expect(memoryHistory(tab)).toEqual(winners);
        expect(Object.keys(historyOf(world.storage.local))).toHaveLength(4);
        expect(background(world).console.warn.join()).toContain('Disk error');

        // the retry cleans up
        await world.advance(2 * SYNCED);
        expect(historyOf(world.storage.local)).toEqual(winners);
        expectSameEverywhere(world, [tab], winners);
    });

    // #24, #17
    test('the other tab hides the video at its next scan and shows one marked unwatched at once', async () => {
        const world = createWorld({ background: true });
        const tabA = await openFeed(world, 'tabA');
        const tabB = await openFeed(world, 'tabB');
        await world.advance(SYNCED);

        mark(tabA, ONE);
        await world.settle();
        expect(memoryHistory(tabB)).toHaveProperty('w' + ONE);
        await world.advance(3 * SECOND);
        expect(isHidden(card(tabB, ONE))).toBe(true);

        tabA.window.unwatchVideo(ONE);
        await world.settle();
        expect(isHidden(card(tabB, ONE))).toBe(false);
    });
});

describe('merge before write', () => {
    // #3
    test('an entry another device adds between two marks survives the second', async () => {
        const world = createWorld({ background: true });
        const tab = await openFeed(world, 'tab');
        mark(tab, ONE);
        await world.advance(SYNCED);

        const OTHER = 'w' + vid(1);
        const { vw_0: batch } = world.storage.sync;
        world.storage.remoteChange({ set: { vw_0: [...batch, packed(OTHER, T0 - HOUR)] } });
        // before the writer has looked at it
        mark(tab, TWO);
        await world.advance(SYNCED);

        expect(syncOperations(world.storage.sync)).toEqual([OTHER, 'w' + ONE, 'w' + TWO].sort());
        expectSameEverywhere(world, [tab], historyOf(world.storage.local));
    });

    // #3
    test('also one that arrives while the writer is writing', async () => {
        const world = createWorld({ background: true });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const write = world.storage.hold({ context: 'background', area: 'sync', method: 'set' });
        mark(tab, ONE);
        await world.advance(SECOND);
        expect(write.held).toHaveLength(1);

        // another device's first batch, which this write is about to replace
        world.storage.remoteChange({ set: { vw_meta: { version: 2 }, vw_0: [packed('w' + vid(1), T0 - HOUR)], vw_1: [packed('w' + vid(2), T0 - HOUR)] } });
        write.release();
        await world.advance(2 * SYNCED);

        // the batch that was replaced is the other device's to put back; the one that wasn't is here
        expect(syncOperations(world.storage.sync)).toEqual(expect.arrayContaining(['w' + ONE, 'w' + vid(2)]));
        expectSameEverywhere(world, [tab], historyOf(world.storage.local));
    });

    // #3: reads that fail, or answer with nothing
    test.each(['sync', 'local'].flatMap(area => [[area, 'an error', 'Read failed'], [area, 'nothing', null]]))(
        'nothing is written from a read of %s that brings %s', async (area, label, message) => {
            const local = localHistory(5);
            const other = localHistory(5, { start: 100 });
            const sync = { ...syncOf(other), ...SHOW_WATCHED };
            const world = createWorld({ local, sync });
            const read = { context: 'background', area, method: 'get', key: null };
            // the pass at the start, and the first retry 5 to 6 s later
            world.storage.fail({ ...read, times: 2 }, message);
            world.startBackground();

            await world.advance(10 * SECOND);
            expect(world.storage.ops(read).slice(0, 2).map(op => op.applied)).toEqual([false, false]);
            expect(historyOf(world.storage.local)).toEqual(local);
            expect(world.storage.sync).toEqual(sync);
            expect(world.storage.local[WRITER]).toMatchObject({ failures: 2, error: { message: message || 'storage.' + area + ' returned no data' } });

            // the next retry, 15 to 18 s after the second failure
            await world.advance(20 * SECOND);
            expectSameEverywhere(world, [], { ...local, ...other });
            expect(world.storage.local[WRITER]).toMatchObject({ failures: 0, error: null, retryAt: 0 });
        });

    // #18
    test('sync storage of a newer version is left alone, and the marks stay here', async () => {
        const sync = { vw_meta: { version: 3, clearedAt: T0 }, vw_0: ['something else'] };
        const world = createWorld({ background: true, local: localHistory(3), sync });
        const tab = await openFeed(world, 'tab');
        mark(tab, ONE);
        await world.advance(10 * SYNCED);

        expect(world.storage.sync).toEqual(sync);
        expect(Object.keys(historyOf(world.storage.local))).toHaveLength(4);
        expect(world.storage.local[WRITER].error.message).toContain('newer version');
    });
});

describe('what the user just did wins', () => {
    // #8
    test('watch, unwatch, watch and unwatch within one second: the last one, also after the round trip', async () => {
        for (const presses of [1, 2, 3, 4]) {
            const world = createWorld({ background: true, sync: SHOW_WATCHED });
            const tab = await openFeed(world, 'tab');
            await world.advance(SYNCED + 100);
            for (let i = 0; i < presses; i++) {
                (i % 2 === 0 ? mark : unmark)(tab, ONE);
                await world.advance(20);
            }
            await world.advance(2 * SYNCED);
            const operation = (presses % 2 === 1 ? 'w' : 'n') + ONE;
            expect(Object.keys(historyOf(world.storage.local))).toEqual([operation]);
            expectSameEverywhere(world, [tab], historyOf(world.storage.local));

            // another device sends the batches back as they were at each step
            for (const entry of ['w', 'n'].map(kind => packed(kind + ONE, T0 + SYNCED))) {
                world.storage.remoteChange({ set: { vw_0: [entry] } });
                await world.advance(2 * SYNCED);
                expect(Object.keys(historyOf(world.storage.local))).toEqual([operation]);
            }
        }
    });

    // #8
    test.each([['w', 'n'], ['n', 'w']])('reversing a "%s" from the future (another device\'s fast clock)', async (known, reversal) => {
        const FUTURE = T0 + 24 * HOUR;
        const history = { [known + ONE]: FUTURE };
        const world = createWorld({ background: true, local: history, sync: { ...syncOf(history), ...SHOW_WATCHED } });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);

        (reversal === 'w' ? mark : unmark)(tab, ONE);
        await world.advance(SYNCED);
        // the other device sends its operation again
        world.storage.remoteChange({ set: { vw_0: [packed(known + ONE, FUTURE)] } });
        await world.advance(2 * SYNCED);

        expect(Object.keys(historyOf(world.storage.local))).toEqual([reversal + ONE]);
        expectSameEverywhere(world, [tab], historyOf(world.storage.local));
    });

    // #8, #24: a page that never loads the history
    test('watching a video marked "unwatched" in the future, on its own page', async () => {
        const world = createWorld({ background: true, local: { ['n' + ONE]: T0 + 24 * HOUR } });
        const tab = await openWatchPage(world, ONE);
        await world.advance(SYNCED);

        expect(Object.keys(historyOf(world.storage.local))).toEqual(['w' + ONE]);
        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE]);
        expect(memoryHistory(tab)).toEqual(historyOf(world.storage.local));
        expect(tab.get('watchedVideosLoaded')).toBe(false);
    });

    // #7
    test('a newer "watched" from sync replaces the time of an older one, in local and in the tabs', async () => {
        const local = { ['w' + ONE]: T0 - 3 * HOUR };
        const world = createWorld({ background: true, local, sync: syncOf(local) });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);

        world.storage.remoteChange({ set: { vw_0: [packed('w' + ONE, T0 - HOUR)] } });
        await world.advance(SYNCED);

        expectSameEverywhere(world, [tab], { ['w' + ONE]: T0 - HOUR });
    });
});

describe('a clear from another device', () => {
    const CLEAR = T0 - 2 * HOUR + 300;

    // #9
    test.each([['with vw_meta', { version: 2, clearedAt: CLEAR }], ['and vw_meta gone later', null], ['and an older vw_meta later', { version: 2, clearedAt: CLEAR - HOUR }]])(
        'keeps what is from a later second, %s', async (label, laterMeta) => {
            const history = {
                ['w' + vid(1)]: CLEAR - HOUR,
                ['w' + vid(2)]: CLEAR + 200, // the same second
                ['w' + vid(3)]: CLEAR + SECOND,
                ['n' + vid(4)]: CLEAR + HOUR,
            };
            const kept = { ['w' + vid(3)]: CLEAR + SECOND, ['n' + vid(4)]: CLEAR + HOUR };
            const world = createWorld({ background: true, local: history, sync: syncOf(history) });
            const tab = await openFeed(world, 'tab');
            await world.advance(SYNCED);

            world.storage.remoteChange({ set: { vw_meta: { version: 2, clearedAt: CLEAR }, vw_0: [] } });
            await world.advance(SYNCED);
            expectSameEverywhere(world, [tab], kept);
            expect(world.storage.local.vw_last_cleared).toBe(CLEAR);

            // a device that never heard of the clear writes everything back
            const back = { set: syncOf(history, { meta: laterMeta }), remove: laterMeta ? [] : ['vw_meta'] };
            world.storage.remoteChange(back);
            await world.advance(2 * SYNCED);
            expectSameEverywhere(world, [tab], kept);
            expect(world.storage.sync.vw_meta).toEqual({ version: 2, clearedAt: CLEAR });
        });

    // #9
    test('entries without a time are not taken after a clear', async () => {
        const world = createWorld({ background: true, local: { vw_last_cleared: CLEAR }, sync: { vw_0: ['w' + vid(1), 'n' + vid(2)] } });
        await world.advance(SYNCED);

        expect(historyOf(world.storage.local)).toEqual({});
        expect(syncOperations(world.storage.sync)).toEqual([]);
    });

    // #9
    test('without a clear they are, in their order, and never over an operation with a time', async () => {
        const local = { ['n' + vid(1)]: T0 - HOUR };
        const world = createWorld({ background: true, local, sync: { vw_0: ['w' + vid(1), 'w' + vid(2), 'n' + vid(3)] } });
        await world.advance(SYNCED);

        const stored = historyOf(world.storage.local);
        expect(Object.keys(stored)).toEqual(['n' + vid(1), 'n' + vid(3), 'w' + vid(2)]);
        expect(stored['n' + vid(1)]).toBe(T0 - HOUR);
        expect(stored['w' + vid(2)]).toBeGreaterThan(stored['n' + vid(3)]);
        expect(Object.keys(syncHistory(world.storage.sync)).sort()).toEqual(Object.keys(stored));
    });

    // #9: marks in the second of the clear and right after it
    test('a mark made right after the clear survives', async () => {
        const world = createWorld({ background: true });
        const tab = await openFeed(world, 'tab');
        const watchPage = await openWatchPage(world, THREE);
        await world.advance(SYNCED);
        const clearedAt = world.now() + 100;
        world.storage.remoteChange({ set: { vw_meta: { version: 2, clearedAt }, vw_0: [] } });
        await world.advance(300);
        expect(world.storage.local.vw_last_cleared).toBe(clearedAt);
        expect(Math.floor(world.now() / SECOND)).toBe(Math.floor(clearedAt / SECOND));

        mark(tab, ONE);
        watchPage.window.watchVideo(TWO);
        await world.advance(2 * SYNCED);

        expect(Object.keys(historyOf(world.storage.local))).toEqual(['w' + ONE, 'w' + TWO]);
        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE, 'w' + TWO]);
    });
});

describe('the first run after the update', () => {
    // #19
    test('a history that is the same in both stores is not touched', async () => {
        // the times in local have milliseconds, sync the whole seconds
        const local = Object.fromEntries(Object.entries(localHistory(700)).map(([key, time], i) => [key, time + (i % 1000)]));
        const sync = syncOf(local, { perBatch: 311 });
        const world = createWorld({ background: true, local, sync });
        background(world).install({ reason: 'update', previousVersion: '0.31.1' });
        const tab = await openFeed(world, 'tab');
        await world.advance(2 * SYNCED);

        expect(syncCalls(world)).toEqual([]);
        expect(world.storage.sync).toEqual(sync);
        expect(historyOf(world.storage.local)).toEqual(local);
        expect(memoryHistory(tab)).toEqual(local);
        // nothing of the history was written again
        expect(world.storage.ops({ area: 'local', method: 'set' }).flatMap(op => op.keys).filter(key => /^[wn]v/.test(key))).toEqual([]);
    });

    // #19
    test('a divergent one is merged', async () => {
        const local = localHistory(20);
        const other = localHistory(20, { start: 10, newest: T0 - 11 * HOUR });
        const world = createWorld({ background: true, local, sync: syncOf(other) });
        await world.advance(SYNCED);

        expectSameEverywhere(world, [], { ...other, ...local });
    });

    // #19
    test('bare video ids of old versions become "watched" once, and go only after that is stored', async () => {
        const OLD = vid(1);
        const local = { [OLD]: T0 - HOUR, [vid(2)]: 'no time', 'an.other.key': T0, 'eleven.char': T0 };
        const world = createWorld({ background: true, local, sync: SHOW_WATCHED });
        const write = world.storage.hold({ context: 'background', area: 'local', method: 'set', key: 'w' + OLD });
        const tab = await openFeed(world, 'tab');
        await world.advance(SECOND);
        expect(write.held).toHaveLength(1);
        expect(world.storage.local[OLD]).toBe(T0 - HOUR);
        // the page counts it as watched already
        expect(memoryHistory(tab)).toEqual({ ['w' + OLD]: T0 - HOUR });

        write.release();
        await world.advance(SYNCED);
        expect(world.storage.local).not.toHaveProperty(OLD);
        expect(world.storage.local).toMatchObject({ ['w' + OLD]: T0 - HOUR, [vid(2)]: 'no time', 'an.other.key': T0, 'eleven.char': T0 });
        expect(syncOperations(world.storage.sync)).toEqual(['w' + OLD]);

        const before = lastOpId(world);
        await world.advance(10 * SYNCED);
        expect(world.storage.ops().filter(op => op.id > before && op.context === 'background')).toEqual([]);
    });
});

describe('both backgrounds', () => {
    // #20
    test.each([
        ['chrome', ['pages/background.js', 'historyCore.js', 'pages/historyWriter.js']],
        ['firefox', ['historyCore.js', 'pages/historyWriter.js', 'pages/background.js']],
    ])('%s: the writer and what the background did before both work', async (flavour, scripts) => {
        const world = createWorld({ flavour, background: true });
        expect(background(world).scripts).toEqual(scripts);
        expect(background(world).eval('[typeof window, typeof document]')).toEqual(flavour === 'chrome' ? ['undefined', 'undefined'] : ['object', 'object']);
        background(world).install({ reason: 'install' });
        const tab = await openFeed(world, 'tab');
        mark(tab, ONE);
        await world.advance(SYNCED);

        expect(world.createdTabs.map(created => created.url)).toEqual(['pages/changelog.html']);
        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE]);
    });
});

describe('every way to mark a video', () => {
    // #24
    test('a watch page and a Shorts page, without the history loaded', async () => {
        const local = localHistory(50);
        const world = createWorld({ background: true, local, sync: syncOf(local) });
        await openWatchPage(world, ONE);
        await world.openTab('https://www.youtube.com/shorts/' + TWO);
        await world.advance(SYNCED);

        expect(world.contexts.filter(context => context.kind === 'content').map(tab => tab.get('watchedVideosLoaded'))).toEqual([false, false]);
        const now = historyOf(world.storage.local);
        expect(Object.keys(now)).toHaveLength(52);
        expectSameEverywhere(world, [], now);

        // opened again: watched now, so that it wins over an "unwatched" of another device in between
        const reopenedAt = world.now();
        await openWatchPage(world, ONE);
        await world.advance(SYNCED);
        expect(historyOf(world.storage.local)).toEqual({ ...now, ['w' + ONE]: expect.any(Number) });
        expect(world.storage.local['w' + ONE]).toBeGreaterThanOrEqual(reopenedAt);
        world.storage.remoteChange({ set: { vw_9: packed({ ['n' + ONE]: reopenedAt - SECOND }) } });
        await world.advance(SYNCED);
        expect(world.storage.local).toHaveProperty('w' + ONE);
    });

    // #24
    test('YouTube\'s progress bar', async () => {
        const settings = { 'settings.mark.watched.youtube.watched': true };
        const world = createWorld({ background: true, local: { settings_cache: settings }, sync: { settings } });
        await openFeed(world, 'tab');
        await world.advance(SYNCED);

        // the fixture's second video has one
        expect(Object.keys(historyOf(world.storage.local))).toContain('wtestVid_002');
        expect(syncOperations(world.storage.sync)).toEqual(Object.keys(historyOf(world.storage.local)));
    });

    // #24
    test('Undo of Mark all leaves alone what another tab or device marked in between', async () => {
        const world = createWorld({ background: true, sync: SHOW_WATCHED });
        const tab = await openFeed(world, 'tab');
        const other = await openFeed(world, 'other');
        await world.advance(SYNCED);

        tab.window.markAllAsWatched();
        await world.advance(2 * SECOND);
        const all = Object.keys(historyOf(world.storage.local)).map(key => key.slice(1));
        expect(all.length).toBeGreaterThan(5);
        unmark(other, ONE);
        mark(other, ONE);
        await world.settle();
        const markedAgain = world.storage.local['w' + ONE];

        tab.click('#osasoft-better-subscriptions_mark-all-undo');
        await world.advance(2 * SYNCED);

        const now = historyOf(world.storage.local);
        expect(now['w' + ONE]).toBe(markedAgain);
        expect(Object.keys(now).sort()).toEqual(all.map(id => (id === ONE ? 'w' : 'n') + id).sort());
        expectSameEverywhere(world, [tab, other], now);
    });
});

test('the fixture has the videos these tests mark', async () => {
    const world = createWorld();
    const tab = await world.openTab('https://www.youtube.com/feed/subscriptions', { fixture: FEED });
    expect([ONE, TWO, THREE].map(id => card(tab, id) !== null)).toEqual([true, true, true]);
});
