/**
 * Several devices: each is a world with stores of its own, and the browser's sync between them is
 * SyncServer (helpers.js). Also devices still on a version from before the writer, and sync storage
 * that is full. Numbers in the names: the acceptance criteria of the change.
 */

const { SYNC_LIMITS } = require('..');
const {
    createWorld, SECOND, HOUR, T0, SYNCED, vid, localHistory, packed, syncOf, historyOf, syncHistory, syncOperations,
    openFeed, mark, unmark, syncCalls, lastOpId, inWholeSeconds, expectSameEverywhere, SyncServer, oldVersionWrites,
} = require('./helpers');

const [ONE, TWO] = ['testVid_001', 'testVid_006'];
const entriesOf = world => Object.keys(world.storage.sync).filter(key => /^vw_\d+$/.test(key)).flatMap(key => world.storage.sync[key]).sort();
const newestFirst = (a, b) => b.key.localeCompare(a.key, 'en', { numeric: true });

describe('a device that is behind', () => {
    // #4
    test('an older copy of sync storage: what it lacks is put back, once, without a mark', async () => {
        const history = localHistory(900);
        const world = createWorld({ background: true, local: history, sync: syncOf(history, { perBatch: 300 }) });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const calls = syncCalls(world).length;

        const old = Object.fromEntries(Object.entries(history).slice(400));
        oldVersionWrites(world, old);
        await world.advance(SYNCED);

        expectSameEverywhere(world, [tab], history);
        expect(syncCalls(world).length - calls).toBe(1);
        await world.advance(20 * SYNCED);
        expect(syncCalls(world).length - calls).toBe(1);
    });

    // #4: the change arrives key by key, over a second
    test('it waits for the changes to settle', async () => {
        const history = localHistory(900);
        const sync = syncOf(history, { perBatch: 300 });
        const world = createWorld({ background: true, local: history, sync });
        await world.advance(SYNCED);

        for (const key of ['vw_0', 'vw_1', 'vw_2']) {
            world.storage.remoteChange({ set: { [key]: sync[key].slice(10) } });
            await world.advance(200);
        }
        expect(syncCalls(world)).toEqual([]);
        await world.advance(SYNCED);

        expect(syncCalls(world)).toHaveLength(1);
        expectSameEverywhere(world, [], history);
    });

    // #4, #18: an old version rewrites everything from its memory at each of its marks
    test('a device on the old version takes turns with this one: nothing is lost, and it stops', async () => {
        const world = createWorld({ background: true, local: localHistory(30), sync: syncOf(localHistory(30)) });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        // loaded before this device's marks, it never reloads
        const memory = { ...localHistory(30) };
        const expected = { ...memory };
        for (let round = 0; round < 5; round++) {
            const marked = ['testVid_001', 'testVid_002', 'testVid_006', 'testVid_007', 'testVid_008'][round];
            tab.window.watchVideo(marked);
            await world.settle();
            expected['w' + marked] = world.storage.local['w' + marked];
            await world.advance(SECOND);
            memory['w' + vid(100 + round)] = expected['w' + vid(100 + round)] = T0 + round * SECOND;
            oldVersionWrites(world, memory);
            await world.advance(SECOND);
        }
        await world.advance(2 * SYNCED);

        expectSameEverywhere(world, [tab], expected);
        const calls = syncCalls(world).length;
        await world.advance(20 * SYNCED);
        expect(syncCalls(world)).toHaveLength(calls);
        // what an old version can read: the same format
        expect(world.storage.sync.vw_meta).toEqual({ version: 2 });
        expect(entriesOf(world).every(entry => /^[wn][\w-]{11}:[0-9a-z]+$/.test(entry))).toBe(true);
    });

    // #4: cleared on another device (without "propagate")
    test('sync storage emptied elsewhere stays empty until the next mark here', async () => {
        const history = localHistory(5);
        const world = createWorld({ background: true, local: history, sync: syncOf(history) });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);

        world.storage.remoteChange({ remove: ['vw_meta', 'vw_0'] });
        await world.advance(20 * SYNCED);
        expect(world.storage.sync).toEqual({});
        expect(historyOf(world.storage.local)).toEqual(history);

        mark(tab, ONE);
        await world.advance(SYNCED);
        expect(Object.keys(syncHistory(world.storage.sync))).toHaveLength(6);
    });
});

describe('two updated devices', () => {
    const exchanges = [
        ['in the order of the keys', {}],
        ['the last batches first', { order: newestFirst }],
        ['a second between two keys', { between: SECOND }],
        ['a second between two keys, the last batches first', { order: newestFirst, between: SECOND }],
    ];

    // #5
    test.each(exchanges)('end with the same history and then write nothing more (%s)', async (label, delivery) => {
        const devices = [
            createWorld({ background: true, local: localHistory(1000, { newest: T0 - HOUR }) }),
            createWorld({ background: true, local: localHistory(1000, { start: 700, newest: T0 - HOUR - 7 * SECOND }) }),
        ];
        const tabs = await Promise.all(devices.map(world => openFeed(world, 'tab')));
        const server = new SyncServer(...devices);
        await server.run(delivery);
        // both mark at the same time, the same video differently
        mark(tabs[0], ONE);
        mark(tabs[1], TWO);
        mark(tabs[1], ONE);
        tabs[1].window.unwatchVideo(ONE);
        await server.run(delivery);

        expect(entriesOf(devices[0])).toEqual(entriesOf(devices[1]));
        expect(entriesOf(devices[0])).toHaveLength(1702);
        const [first, second] = devices.map(world => inWholeSeconds(historyOf(world.storage.local)));
        expect(first).toEqual(second);
        expect(first).toHaveProperty('n' + ONE);
        devices.forEach((world, i) => expectSameEverywhere(world, [tabs[i]], first));

        const calls = devices.map(world => syncCalls(world).length);
        for (const world of devices) {
            await world.advance(20 * SYNCED);
        }
        expect(devices.map(world => syncCalls(world).length)).toEqual(calls);
    });

    // #5, #6: more than fits, and each device has older videos the other has never seen
    test('with different old videos over the quota they hold the same newest ones', async () => {
        const shared = localHistory(3000);
        const tails = [
            localHistory(2500, { start: 10000, newest: T0 - 3000 * HOUR }),
            localHistory(2500, { start: 20000, newest: T0 - 3000 * HOUR - 1800 * SECOND }),
        ];
        const devices = tails.map(tail => createWorld({ background: true, local: { ...shared, ...tail } }));
        const server = new SyncServer(...devices);
        await server.run();

        const held = entriesOf(devices[0]);
        expect(entriesOf(devices[1])).toEqual(held);
        expect(held.length).toBeGreaterThan(4000);
        expect(held.length).toBeLessThan(8000);
        // exactly the newest of both devices' together, by second and then by video id
        const all = { ...shared, ...tails[0], ...tails[1] };
        const newest = Object.keys(all).sort((a, b) => all[b] - all[a] || (a.slice(1) < b.slice(1) ? -1 : 1)).slice(0, held.length);
        expect(held).toEqual(newest.map(operation => packed(operation, all[operation])).sort());
        // the rest stays where it was
        devices.forEach((world, i) => expect(historyOf(world.storage.local)).toMatchObject(tails[i]));

        const calls = devices.map(world => syncCalls(world).length);
        for (const world of devices) {
            await world.advance(20 * SYNCED);
        }
        expect(devices.map(world => syncCalls(world).length)).toEqual(calls);
    });

    // #9
    test('a clear on one while the other marks: the mark stays on both, the rest goes from both', async () => {
        const history = localHistory(40);
        const devices = [0, 1].map(() => createWorld({ background: true, local: history, sync: syncOf(history) }));
        const tabs = await Promise.all(devices.map(world => openFeed(world, 'tab')));
        const server = new SyncServer(...devices);
        await server.run();

        const settings = await devices[0].openSettings();
        await devices[0].settle();
        settings.click(settings.document.getElementById('watched.clear'));
        settings.fill('input[name="clear-scope"][value="propagate"]', true);
        settings.click('#modal-confirm');
        await devices[1].advance(2 * SECOND);
        mark(tabs[1], ONE);
        await server.run();

        const expected = { ['w' + ONE]: devices[1].storage.local['w' + ONE] };
        devices.forEach((world, i) => expectSameEverywhere(world, [tabs[i]], expected));
        expect(devices[0].storage.sync).toEqual(devices[1].storage.sync);
    });

    // #7, #8
    test('unwatching on one what the other watched before, delivered late, in both directions', async () => {
        const devices = [0, 1].map(() => createWorld({ background: true, sync: { settings: { 'settings.hide.watched.default': false } } }));
        const tabs = await Promise.all(devices.map(world => openFeed(world, 'tab')));
        const server = new SyncServer(...devices);
        mark(tabs[0], ONE);
        await server.run();
        // offline: 1 unwatches it, and later 0 (which doesn't know) unwatches and watches it again
        unmark(tabs[1], ONE);
        await devices[1].advance(SYNCED);
        await devices[0].advance(2 * SYNCED);
        unmark(tabs[0], ONE);
        await devices[0].advance(SYNCED);
        mark(tabs[0], ONE);
        await server.run();

        const expected = historyOf(devices[0].storage.local);
        expect(Object.keys(expected)).toEqual(['w' + ONE]);
        devices.forEach((world, i) => expectSameEverywhere(world, [tabs[i]], expected));
    });
});

describe('sync storage that is full', () => {
    // #6, #15
    test('holds the newest within the limits, whatever the other keys take, and is not written again', async () => {
        const settings = { 'settings.hide.title.patterns': '猫'.repeat(300) };
        const history = localHistory(7000);
        const world = createWorld({
            background: true, local: { ...history, vw_last_cleared: T0 - 7001 * HOUR },
            sync: { settings, channel_exceptions: ['@someone'] },
        });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);

        const held = Object.keys(syncHistory(world.storage.sync));
        expect(held.length).toBeGreaterThan(4000);
        expect(held.sort()).toEqual(Object.keys(history).slice(0, held.length).sort());
        expect(world.storage.bytesInUse('sync')).toBeLessThanOrEqual(SYNC_LIMITS.QUOTA_BYTES - 2560);
        expect(world.storage.sync).toMatchObject({ settings, channel_exceptions: ['@someone'], vw_meta: { version: 2, clearedAt: T0 - 7001 * HOUR } });
        expect(Object.keys(historyOf(world.storage.local))).toHaveLength(7000);
        expect(syncCalls(world).map(op => op.error)).toEqual([null]);

        await world.advance(20 * SYNCED);
        expect(syncCalls(world)).toHaveLength(1);

        // a mark puts the oldest one out, in one write
        mark(tab, ONE);
        await world.advance(SYNCED);
        expect(syncCalls(world).map(op => op.error)).toEqual([null, null]);
        expect(syncOperations(world.storage.sync)).toContain('w' + ONE);
        expect(syncOperations(world.storage.sync).length).toBeLessThanOrEqual(held.length + 1);
    });

    // #6: many of the same second at the cut
    test('entries of the same second are cut by their video id', async () => {
        const same = Object.fromEntries(Object.keys(localHistory(7000)).reverse().map((key, i) => [key, T0 - HOUR + (i % 900)]));
        const devices = [createWorld({ background: true, local: same }), createWorld({ background: true, local: Object.fromEntries(Object.entries(same).reverse()) })];
        for (const world of devices) {
            await world.advance(SYNCED);
        }

        const held = syncOperations(devices[0].storage.sync);
        expect(held).toEqual(Object.keys(same).sort().slice(0, held.length));
        expect(devices[1].storage.sync).toEqual(devices[0].storage.sync);
    });

    // #6: the settings grew: fewer batches than before
    test('a smaller share empties and removes the batches it no longer needs, within the quota', async () => {
        const history = localHistory(6000);
        const world = createWorld({ background: true, local: history });
        await world.advance(SYNCED);
        const batches = () => Object.keys(world.storage.sync).filter(key => /^vw_\d+$/.test(key));
        const before = batches().length;
        const since = lastOpId(world);

        world.storage.remoteChange({ set: { vw_0: [], other: 'x'.repeat(20000) } });
        await world.advance(SYNCED);

        const calls = syncCalls(world).filter(op => op.id > since);
        expect(calls.map(op => [op.method, op.error])).toEqual([['set', null], ['remove', null]]);
        expect(batches().length).toBeLessThan(before);
        expect(batches().every(key => world.storage.sync[key].length > 0)).toBe(true);
        expect(world.storage.bytesInUse('sync')).toBeLessThanOrEqual(SYNC_LIMITS.QUOTA_BYTES);
    });
});
