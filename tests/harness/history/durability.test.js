/**
 * What was marked is never lost: tabs that close, a background that is stopped at any point, writes
 * that fail, histories that are being loaded. Numbers in the names: the acceptance criteria of the
 * change.
 */

const {
    createWorld, SECOND, HOUR, T0, MINUTE, SYNCED, WRITER, vid, localHistory, packed, syncOf, historyOf, syncOperations, memoryHistory,
    card, eye, crossedEye, isHidden, isFaded, background, openFeed, openWatchPage, mark, unmark, syncCalls, lastOpId, expectSameEverywhere,
} = require('./helpers');

const [ONE, TWO, THREE] = ['testVid_001', 'testVid_006', 'testVid_007'];
const SHOW_WATCHED = { settings: { 'settings.hide.watched.default': false } };
const isRunning = world => background(world) !== undefined;

describe('a mark survives', () => {
    // #10
    test('its tab closing as soon as it is stored', async () => {
        const world = createWorld({ background: true });
        await world.advance(SYNCED);
        const tab = await openWatchPage(world, ONE);
        await world.settle();
        expect(world.storage.local).toHaveProperty('w' + ONE);
        tab.close();
        await world.advance(SYNCED);

        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE]);
    });

    // #10: the storage calls of a pass that merges, cleans up and publishes, one after the other. The
    // background is stopped when the call was made and when it was carried out, before the answer.
    const history = localHistory(5);
    const stored = { ...history, ['w' + vid(50)]: T0 - 3 * HOUR, ['n' + vid(50)]: T0 - 2 * HOUR };
    const other = { ['w' + vid(60)]: T0 - HOUR };

    async function markWithPassAhead({ firstPassDone }) {
        const world = createWorld({ background: true, local: stored, sync: { ...syncOf(other), vw_1: [packed('w' + vid(61), T0 - HOUR)], ...SHOW_WATCHED } });
        if (firstPassDone) {
            await world.advance(SYNCED);
        }
        const tab = await openFeed(world, 'tab');
        await world.settle();
        mark(tab, ONE);
        await world.settle();
        const expected = { ...history, ['n' + vid(50)]: T0 - 2 * HOUR, ...other, ['w' + vid(61)]: T0 - HOUR, ['w' + ONE]: world.storage.local['w' + ONE] };
        return { world, tab, expected };
    }

    async function passCalls(options) {
        const { world } = await markWithPassAhead(options);
        const since = lastOpId(world);
        await world.advance(SYNCED);
        return world.storage.ops({ context: 'background' }).filter(op => op.id > since).map(op => op.area + '.' + op.method);
    }

    test('the passes stopped below make these calls', async () => {
        expect(await passCalls({ firstPassDone: false })).toEqual([
            'local.get', // the state
            'sync.get', 'local.get', 'local.set', 'local.get', 'local.remove', // merged into local
            'local.set', 'sync.set', 'sync.remove', 'sync.get', // counted, written, read back
            'local.set', // done
        ]);
        expect(await passCalls({ firstPassDone: true })).toEqual(['sync.get', 'local.get', 'local.set', 'sync.set', 'sync.get', 'local.set']);
    });

    const steps = [...Array.from({ length: 11 }, (_, i) => [i + 1, false]), ...Array.from({ length: 6 }, (_, i) => [i + 1, true])];
    test.each(steps.flatMap(([nth, firstPassDone]) => [['apply', nth, firstPassDone], ['answer', nth, firstPassDone]]))(
        'the background being stopped at the %s of storage call %i of a pass (the mark in a pass of its own: %s)', async (stage, nth, firstPassDone) => {
            const { world, tab, expected } = await markWithPassAhead({ firstPassDone });
            const gate = world.storage.hold({ stage, context: 'background', nth });
            await world.advance(SYNCED);
            expect(gate.held).toHaveLength(1);

            world.stopBackground();
            gate.release();
            await world.settle();
            // nothing of the user's: the alarm starts it again
            tab.close();
            await world.advance(2 * MINUTE);

            expect(isRunning(world)).toBe(true);
            expectSameEverywhere(world, [], expected);
            expect(world.storage.local[WRITER]).toMatchObject({ synced: world.storage.local.vw_dirty, error: null, retryAt: 0 });
            // and nothing is left to be woken up for
            expect(world.alarms).toEqual([]);
        });

    // #10
    test('the background being stopped before the pass, and while it waits to try again', async () => {
        const world = createWorld({ background: true });
        const tab = await openWatchPage(world, ONE);
        await world.settle();
        world.stopBackground();
        tab.close();
        world.storage.fail({ context: 'background', area: 'sync', method: 'set', times: 2 }, 'Offline');

        // started by the alarm, it fails, and is stopped again each time
        for (let failures = 1; failures <= 2; failures++) {
            await world.advance(MINUTE + SECOND);
            expect(isRunning(world)).toBe(true);
            expect(world.storage.local[WRITER]).toMatchObject({ failures, error: { message: 'Offline' } });
            expect(world.storage.sync).toEqual({});
            world.stopBackground();
        }
        await world.advance(MINUTE + SECOND);
        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE]);
        expect(world.storage.local[WRITER]).toMatchObject({ failures: 0, error: null });
    });

    // #10: no background at all while it is stored (an update, a crash); the browser starts later
    test('no background running at all: the next one picks it up from storage', async () => {
        const world = createWorld();
        const tab = await openWatchPage(world, ONE);
        await world.settle();
        tab.close();
        await world.advance(10 * MINUTE);
        expect(world.storage.sync).toEqual({});

        world.startBackground();
        await world.advance(SYNCED);
        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE]);
    });

    test('a message wakes a background that isn\'t started for storage changes', async () => {
        const world = createWorld({ background: true });
        await world.advance(SYNCED);
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        // the change event never reaches it
        world.storage.drop({ stage: 'event', to: 'background', area: 'local', key: 'vw_dirty' });
        mark(tab, ONE);
        await world.advance(SYNCED);

        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE]);
    });
});

describe('a mark recorded while the writer works on the same video', () => {
    // the writer has read the older "watched" and replaces it with a newer one from another device, or
    // removes it: the user's own, stored in between, must be there in the end
    test.each([
        ['set', { ['w' + ONE]: T0 - 3 * HOUR }, { ['w' + ONE]: T0 - 2 * HOUR }],
        ['get', { ['w' + ONE]: T0 - 3 * HOUR }, { ['n' + ONE]: T0 - 2 * HOUR }],
        ['remove', { ['w' + ONE]: T0 - 3 * HOUR }, { ['n' + ONE]: T0 - 2 * HOUR }],
    ])('before its %s', async (method, local, sync) => {
        const world = createWorld({ background: true, local, sync: syncOf(sync) });
        // a tab that never loaded the history, so it can mark at any moment
        const tab = await openWatchPage(world, TWO, { name: 'tab' });
        const key = 'w' + ONE;
        const gate = world.storage.hold({ context: 'background', area: 'local', method, key });
        await world.advance(SECOND);
        expect(gate.held).toHaveLength(1);
        tab.api.storage.local.set({ [key]: world.now(), vw_dirty: 'marked in between' });
        await world.settle();
        const markedAt = world.now();
        gate.release();
        await world.advance(2 * SYNCED);

        const now = historyOf(world.storage.local);
        expect(now[key]).toBe(markedAt);
        expect(now).not.toHaveProperty('n' + ONE);
        expectSameEverywhere(world, [], now);
    });
});

describe('failures', () => {
    // #13
    test.each([true, false])('a mark that can\'t be stored is logged, and memory and card go back (Hide watched: %s)', async hideWatched => {
        const local = { ['w' + TWO]: T0 - HOUR };
        const settings = { 'settings.hide.watched.default': hideWatched };
        const world = createWorld({ background: true, local: { ...local, settings_cache: settings }, sync: { ...syncOf(local), settings } });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);

        world.storage.fail({ context: 'tab', area: 'local', method: 'set', key: 'w' + ONE }, 'Disk full');
        mark(tab, ONE);
        expect(memoryHistory(tab)).toHaveProperty('w' + ONE);
        await world.settle();
        world.claimErrors(/Could not store the watch history: Disk full/, { context: 'tab', kind: 'console.error' });
        world.claimErrors(/Error: Disk full/, { context: 'tab', kind: 'console.error' });
        await world.advance(3 * SECOND);

        expect(memoryHistory(tab)).toEqual(local);
        const looks = videoId => {
            const item = card(tab, videoId);
            return { hidden: isHidden(item), faded: isFaded(item), eye: eye(item) !== null, crossedEye: crossedEye(item) !== null };
        };
        expect(looks(ONE)).toEqual({ hidden: false, faded: false, eye: true, crossedEye: false });

        if (!hideWatched) {
            world.storage.fail({ context: 'tab', area: 'local', method: 'set', key: 'n' + TWO }, 'Disk full');
            unmark(tab, TWO);
            await world.settle();
            world.claimErrors(/Disk full/, { context: 'tab' });
            await world.advance(3 * SECOND);
            expect(memoryHistory(tab)).toEqual(local);
            expect(looks(TWO)).toEqual({ hidden: false, faded: true, eye: false, crossedEye: true });
        }
        expect(historyOf(world.storage.local)).toEqual(local);
        // the next one works
        mark(tab, THREE);
        await world.advance(SYNCED);
        expectSameEverywhere(world, [tab], { ...local, ['w' + THREE]: world.storage.local['w' + THREE] });
    });

    // #13
    test('a page whose history can\'t be read says so and records marks all the same', async () => {
        const local = localHistory(3);
        const world = createWorld({ background: true, local, sync: syncOf(local) });
        world.storage.fail({ context: 'tab', area: 'local', method: 'get', key: null }, 'Disk error');
        const tab = await openFeed(world, 'tab');
        world.claimErrors(/Could not read the watch history/, { context: 'tab' });
        mark(tab, ONE);
        await world.advance(SYNCED);

        expectSameEverywhere(world, [], { ...local, ['w' + ONE]: world.storage.local['w' + ONE] });
    });

    // #13: growing delays, across restarts, shown until a pass succeeds
    test('a sync write that keeps failing is retried ever later, remembered and shown', async () => {
        const world = createWorld({ background: true });
        const page = await openWatchPage(world, TWO);
        await world.advance(SYNCED);
        world.storage.fail({ context: 'background', area: 'sync', method: 'set', times: 8 }, 'QUOTA_BYTES quota exceeded');
        page.window.watchVideo(ONE);
        await world.advance(70 * SECOND);

        world.stopBackground();
        world.startBackground();
        const says = async () => {
            const popup = await world.openPopup();
            const settings = await world.openSettings();
            await world.settle();
            const texts = [popup.$('#popup-sync').textContent, settings.$('#sync-result').textContent];
            popup.close();
            settings.close();
            return texts;
        };
        expect(await says()).toEqual(['Sync failed, will retry', 'The last sync failed and will be retried: QUOTA_BYTES quota exceeded']);
        await world.advance(25 * MINUTE);

        // without the one for the page's own video
        const calls = syncCalls(world).slice(1);
        expect(calls.map(op => op.error === null)).toEqual([...Array(8).fill(false), true]);
        const waits = calls.slice(1).map((op, i) => (op.at - calls[i].at) / SECOND);
        // and up to a fifth more, and the moment before a pass
        [5, 15, 30, 60, 120, 300, 300, 300].forEach((delay, i) => {
            expect(waits[i]).toBeGreaterThanOrEqual(delay);
            expect(waits[i]).toBeLessThanOrEqual(delay * 1.2 + 1);
        });
        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE, 'w' + TWO]);
        expect(await says()).toEqual(['In sync', '']);
    });

    // #13: another failure does not bring the wait forward, a mark doesn't either
    test('marks while it waits to try again are stored here and don\'t hammer sync storage', async () => {
        const world = createWorld({ background: true, sync: SHOW_WATCHED });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        world.storage.fail({ context: 'background', area: 'sync', method: 'set', times: 4 }, 'Offline');
        mark(tab, ONE);
        // failures after 0, 5, 20 and 50 s: the next try is 60 s later
        await world.advance(66 * SECOND);
        const calls = syncCalls(world).length;
        expect(calls).toBe(4);
        for (let i = 0; i < 20; i++) {
            (i % 2 === 0 ? mark : unmark)(tab, TWO);
            await world.advance(SECOND);
        }
        expect(syncCalls(world)).toHaveLength(calls);
        // another device's news comes in meanwhile
        world.storage.remoteChange({ set: { vw_0: [packed('w' + vid(1), T0 - HOUR)] } });
        await world.advance(SECOND);
        expect(memoryHistory(tab)).toHaveProperty('w' + vid(1));

        await world.advance(2 * MINUTE);
        expect(syncOperations(world.storage.sync)).toEqual(['n' + TWO, 'w' + ONE, 'w' + vid(1)].sort());
    });

    test('a computer whose clock is set back doesn\'t wait for the time it was', async () => {
        const world = createWorld({
            local: { ['w' + ONE]: T0 - HOUR, vw_dirty: 'x', [WRITER]: { failures: 3, retryAt: T0 + 48 * HOUR, error: { message: 'Offline', at: T0 + 47 * HOUR, postponed: false } } },
        });
        world.startBackground();
        await world.advance(SYNCED);

        expect(syncOperations(world.storage.sync)).toEqual(['w' + ONE]);
    });
});

describe('marks made while a tab loads its history', () => {
    const local = localHistory(20);

    // #14: on the first load and on a later one, with the change events before or after the answers
    const cases = ['events-first', 'answer-first'].flatMap(order => [false, true].flatMap(eventsPerKey => ['apply', 'answer'].flatMap(stage =>
        ['first', 'later'].map(load => [load, stage, order, eventsPerKey]))));
    test.each(cases)('stay in its memory (%s load, held at the %s; %s; one event per key: %s)', async (load, stage, order, eventsPerKey) => {
        const world = createWorld({ background: true, local, sync: syncOf(local), order, eventsPerKey });
        const other = await openFeed(world, 'other');
        await world.advance(SYNCED);
        const read = { context: 'tab', area: 'local', method: 'get', key: null, stage };
        let gate, tab;
        if (load === 'first') {
            gate = world.storage.hold(read);
            tab = await openFeed(world, 'tab');
        } else {
            tab = await openFeed(world, 'tab');
            gate = world.storage.hold(read);
            tab.window.loadWatchedVideos();
            await world.settle();
        }
        expect(gate.held).toHaveLength(1);

        tab.window.watchVideo(ONE);
        await world.settle();
        mark(other, TWO);
        other.window.unwatchVideo(vid(3));
        await world.settle();
        // confirmed by storage, but not in the snapshot
        tab.window.unwatchVideo(THREE);
        gate.release();
        await world.settle();

        const expected = { ...local, ['w' + ONE]: 0, ['w' + TWO]: 0, ['n' + THREE]: 0, ['n' + vid(3)]: 0 };
        delete expected['w' + vid(3)];
        expect(Object.keys(memoryHistory(tab)).sort()).toEqual(Object.keys(expected).sort());
        expect(tab.get('watchedVideosLoaded')).toBe(true);
        await world.advance(2 * SYNCED);
        expectSameEverywhere(world, [tab, other], historyOf(world.storage.local));
        expect(Object.keys(historyOf(world.storage.local))).toEqual(Object.keys(expected).sort());
    });

    // #14: finding 6 of the audit, the narrowest case: read, marked, assigned, stored
    test.each(['apply', 'answer'])('stay also when they are still being stored as the load ends (held at the %s)', async stage => {
        const world = createWorld({ background: true, local, sync: syncOf(local) });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const load = world.storage.hold({ context: 'tab', area: 'local', method: 'get', key: null, stage: 'answer' });
        const write = world.storage.hold({ context: 'tab', area: 'local', method: 'set', stage });
        tab.window.loadWatchedVideos();
        await world.settle();
        tab.window.watchVideo(ONE);
        tab.window.unwatchVideo(vid(3));
        await world.settle();
        load.release();
        await world.settle();
        const expected = [...Object.keys(local).filter(key => key !== 'w' + vid(3)), 'w' + ONE, 'n' + vid(3)].sort();
        expect(Object.keys(memoryHistory(tab)).sort()).toEqual(expected);

        write.release();
        await world.advance(SYNCED);
        expect(Object.keys(historyOf(world.storage.local))).toEqual(expected);
        expectSameEverywhere(world, [tab], historyOf(world.storage.local));
    });

    // #14, #21: a clear while it reads
    test('a clear during the load: it reads again', async () => {
        const world = createWorld({ background: true, local, sync: syncOf(local) });
        await world.advance(SYNCED);
        const gate = world.storage.hold({ context: 'tab', area: 'local', method: 'get', key: null, stage: 'answer' });
        const tab = await openFeed(world, 'tab');
        expect(gate.held).toHaveLength(1);
        const settings = await world.openSettings();
        await world.settle();
        settings.click(settings.document.getElementById('watched.clear'));
        settings.click('#modal-confirm');
        await world.settle();
        expect(historyOf(world.storage.local)).toEqual({});
        gate.release();
        await world.advance(SYNCED);

        expect(tab.get('watchedVideosLoaded')).toBe(true);
        expectSameEverywhere(world, [tab], {});
    });
});
