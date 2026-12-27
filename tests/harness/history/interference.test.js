/**
 * Other devices, commands and pages getting in between the steps of the writer: found by the independent
 * review of the single writer, each with the state it left behind before the fix. Numbers in the names:
 * the acceptance criteria of the change.
 */

const {
    createWorld, SECOND, HOUR, MINUTE, T0, SYNCED, WRITER, vid, localHistory, packed, syncOf, historyOf, syncHistory, syncOperations,
    memoryHistory, openFeed, mark, syncCalls, expectSameEverywhere, chooseClear, importFile, toast, result, SyncServer,
    oldVersionWrites,
} = require('./helpers');

const ID = 'testVid_001';
const [W, N] = ['w' + ID, 'n' + ID];
const packedAll = history => Object.keys(history).map(operation => packed(operation, history[operation]));
const WATCHED = { [W]: T0 - HOUR };
const CLEARED = { version: 2, clearedAt: T0 - 5 * SECOND };

async function open(local = WATCHED, sync = syncOf(local)) {
    const world = createWorld({ background: true, local, sync });
    const settings = await world.openSettings();
    await world.advance(5 * SECOND);
    return { world, settings };
}

describe('another device writes', () => {
    // #9
    test('a clear another device overwrites before the next pass still counts', async () => {
        const { world } = await open();
        world.storage.remoteChange({ set: { vw_meta: CLEARED, vw_0: [] } });
        await world.advance(100);
        world.storage.remoteChange({ set: syncOf(WATCHED) });
        await world.advance(SYNCED);

        expect(historyOf(world.storage.local)).toEqual({});
        expect(syncOperations(world.storage.sync)).toEqual([]);
        expect(world.storage.local.vw_last_cleared).toBe(CLEARED.clearedAt);
    });

    // #9
    test('and one that comes while this device\'s history is left cleared', async () => {
        const { world, settings } = await open();
        chooseClear(settings, 'local');
        await world.settle();
        world.storage.remoteChange({ set: { vw_meta: CLEARED, vw_0: [] } });
        await world.advance(SYNCED);
        world.storage.remoteChange({ set: syncOf(WATCHED) });
        await world.advance(SYNCED);
        await openFeed(world, 'tab');
        await world.advance(SYNCED);

        expect(historyOf(world.storage.local)).toEqual({});
    });

    // #3
    test('what arrives while this device\'s write is under way is not lost', async () => {
        const { world } = await open({}, {});
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const write = world.storage.hold({ context: 'background', area: 'sync', method: 'set' });
        mark(tab, ID);
        await world.advance(300);
        expect(write.count).toBe(1);
        const theirs = { ['w' + vid(2)]: T0 - SECOND };
        world.storage.remoteChange({ set: syncOf(theirs) });
        await world.settle();
        tab.window.watchVideo(vid(3));
        await world.settle();
        write.release();
        await world.advance(SYNCED);

        const history = historyOf(world.storage.local);
        expect(Object.keys(history).sort()).toEqual([W, 'w' + vid(2), 'w' + vid(3)].sort());
        expectSameEverywhere(world, [tab], history);
    });

    // #3, #18
    test('a pass starts over when storage.sync changed after it read it', async () => {
        const { world } = await open({}, {});
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        mark(tab, ID);
        await world.settle();
        const read = world.storage.hold({ context: 'background', area: 'local', method: 'get', key: null });
        await world.advance(300);
        expect(read.count).toBe(1);
        world.storage.remoteChange({ set: { vw_meta: { version: 3 }, vw_0: ['a newer format'] } });
        read.release();
        await world.advance(MINUTE);

        expect(world.storage.sync).toMatchObject({ vw_meta: { version: 3 }, vw_0: ['a newer format'] });
        world.takeErrors(/newer version/);
    });

    // #4, #21
    test('"Clear sync" that reaches an idle device in pieces stays, until something is marked there', async () => {
        const [one, two] = [await open(), await open()];
        const server = new SyncServer(one.world, two.world);
        chooseClear(one.settings, 'sync');
        await one.world.advance(SYNCED);
        await server.run({ between: SECOND });
        for (const { world } of [one, two]) {
            expect(syncOperations(world.storage.sync)).toEqual([]);
            expect(historyOf(world.storage.local)).toEqual(WATCHED);
        }

        const tab = await openFeed(two.world, 'tab');
        tab.window.watchVideo(vid(7));
        await server.run({ between: SECOND });
        expect(syncOperations(one.world.storage.sync)).toEqual([W, 'w' + vid(7)].sort());
        expect(two.world.storage.sync).toEqual(one.world.storage.sync);
    });

    // #5, #6
    test('devices that have different room for the history come to rest', async () => {
        const history = localHistory(5000);
        const settings = { 'settings.hide.title.patterns': '猫'.repeat(300) };
        const devices = [createWorld({ background: true, local: history }), createWorld({ background: true, local: history, sync: { settings } })];
        const server = new SyncServer(...devices);
        expect(await server.run({ rounds: 8 })).toBeLessThan(8);

        devices.forEach(world => expect(historyOf(world.storage.local)).toEqual(history));
        expect(syncOperations(devices[0].storage.sync)).toEqual(syncOperations(devices[1].storage.sync));
        expect(syncOperations(devices[0].storage.sync).length).toBeGreaterThan(4000);
    });
});

describe('another device writes, second review', () => {
    // #4
    test.each(['chrome', 'firefox'])('a history an old device cut shorter, its removals last, is put back (%s)', async flavour => {
        const history = localHistory(900);
        const world = createWorld({ background: true, local: history, sync: syncOf(history, { perBatch: 300 }), eventsPerKey: true, flavour });
        await world.advance(SYNCED);
        oldVersionWrites(world, Object.fromEntries(Object.entries(history).slice(400)));
        await world.advance(MINUTE);
        expectSameEverywhere(world, [], history);
    });

    // #5, #6
    test.each([[4510, '猫'.repeat(300)], [5000, '<'.repeat(550)]])('%i videos, one device with less room: at rest, and again after a mark', async (count, patterns) => {
        const history = localHistory(count);
        const devices = [{}, { settings: { 'settings.hide.title.patterns': patterns } }]
            .map(sync => createWorld({ background: true, local: history, sync }));
        const server = new SyncServer(...devices);
        expect(await server.run({ rounds: 8 })).toBeLessThan(8);
        const tab = await openFeed(devices[0], 'tab');
        mark(tab, ID);
        expect(await server.run({ rounds: 8 })).toBeLessThan(8);
        devices.forEach(world => {
            expect(syncOperations(world.storage.sync)).toContain(W);
            expect(Object.keys(historyOf(world.storage.local))).toHaveLength(count + 1);
        });
    });

    // #6, #11
    test('oldest entries missing from a full storage.sync are filled up by Force Sync; a small one\'s at once', async () => {
        const full = await open(localHistory(5000), {});
        const before = syncOperations(full.world.storage.sync).length;
        const last = Object.keys(full.world.storage.sync).filter(key => /^vw_\d/.test(key)).sort((a, b) => a.slice(3) - b.slice(3)).at(-1);
        full.world.storage.remoteChange({ set: { [last]: full.world.storage.sync[last].slice(0, -50) } });
        await full.world.advance(SYNCED);
        full.settings.click('#force-sync');
        await full.world.advance(SYNCED);
        expect(syncOperations(full.world.storage.sync)).toHaveLength(before);

        const small = await open(localHistory(100));
        small.world.storage.remoteChange({ set: { vw_0: small.world.storage.sync.vw_0.slice(0, -2) } });
        await small.world.advance(SYNCED);
        expect(syncOperations(small.world.storage.sync)).toHaveLength(100);
    });

    // #21
    test('"Clear sync" soon after a clear for all devices stays too, in pieces', async () => {
        const [one, two] = [await open(), await open()];
        const server = new SyncServer(one.world, two.world);
        chooseClear(one.settings, 'propagate');
        await one.world.settle();
        await server.run({ between: SECOND });
        const tab = await openFeed(one.world, 'tab');
        tab.window.watchVideo(ID);
        await server.run({ between: SECOND });
        expect(syncOperations(two.world.storage.sync)).toEqual([W]);
        chooseClear(one.settings, 'sync');
        await one.world.settle();
        await server.run({ between: SECOND });
        for (const { world } of [one, two]) {
            expect(syncOperations(world.storage.sync)).toEqual([]);
            expect(Object.keys(historyOf(world.storage.local))).toEqual([W]);
        }
    });

    // #9, #13
    test('the time of a clear survives a failing storage.local and the old history coming back', async () => {
        const { world } = await open();
        world.storage.fail({ context: 'background', area: 'local', method: 'set', key: 'vw_last_cleared' }, 'disk busy');
        world.storage.remoteChange({ set: { vw_meta: CLEARED, vw_0: [] } });
        await world.advance(100);
        world.storage.remoteChange({ set: syncOf(WATCHED) });
        await world.advance(MINUTE);
        expectSameEverywhere(world, [], {});
        expect(world.storage.local.vw_last_cleared).toBe(CLEARED.clearedAt);
    });

    // #9
    test('"Clear sync" keeps the time of an earlier clear this device hadn\'t taken in yet', async () => {
        const world = createWorld({ local: WATCHED, sync: { vw_meta: CLEARED } });
        const settings = await world.openSettings();
        await world.settle();
        world.startBackground();
        chooseClear(settings, 'sync');
        await world.advance(SYNCED);
        settings.click('#force-sync');
        await world.advance(SYNCED);
        expect(syncOperations(world.storage.sync)).toEqual([]);
    });

    // #7
    test('an entry without a time doesn\'t beat a dated one that was there before it', async () => {
        const { world } = await open({}, {});
        world.storage.remoteChange({ set: syncOf({ [N]: T0 - SECOND }) });
        await world.settle();
        world.storage.remoteChange({ set: { vw_0: [W] } });
        await world.advance(SYNCED);
        expect(syncOperations(world.storage.sync)).toEqual([N]);
    });

    // #18
    test('a newer version\'s batch isn\'t removed by a write that began before it', async () => {
        const { world } = await open(localHistory(20));
        const answer = world.storage.hold({ context: 'background', area: 'sync', method: 'set', stage: 'answer' });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        tab.window.watchVideo(ID);
        await world.advance(300);
        expect(answer.count).toBe(1);
        world.storage.remoteChange({ set: { vw_meta: { version: 3 }, vw_1: ['new format'] } });
        await world.settle();
        answer.release();
        await world.advance(SYNCED);
        expect(world.storage.sync).toMatchObject({ vw_meta: { version: 3 }, vw_1: ['new format'] });
    });
});

describe('another device writes, third review', () => {
    // #4, #6
    test('a tenth missing from a storage.sync that isn\'t nearly full is put back', async () => {
        const history = localHistory(4100);
        const world = createWorld({ background: true, local: history, sync: syncOf(localHistory(3690), { perBatch: 300 }) });
        await world.advance(SYNCED);
        expect(syncOperations(world.storage.sync)).toHaveLength(4100);
    });

    // #11, #13
    test('Force Sync that failed is done in full by its retry', async () => {
        const history = localHistory(4530);
        const { world, settings } = await open(history, syncOf(localHistory(4450), { perBatch: 300 }));
        expect(syncOperations(world.storage.sync)).toHaveLength(4450);
        world.storage.fail({ context: 'background', area: 'sync', method: 'set' }, 'offline');
        settings.click('#force-sync');
        await world.settle();
        expect(result(settings).kind).toBe('error');
        await world.advance(MINUTE);
        expect(syncOperations(world.storage.sync).length).toBeGreaterThan(4500);
        expect(world.storage.local[WRITER].error).toBeNull();
    });

    // #18, #21
    test.each([[2, 'w' + vid(5) + ':zzzzz'], [3, 'a newer format']])('"Clear sync" doesn\'t remove what another device (version %i) wrote after it looked', async (version, entry) => {
        const history = { [W]: T0 - SECOND };
        const { world, settings } = await open(history, syncOf(history, { meta: CLEARED }));
        expect(world.storage.sync.vw_0).toHaveLength(1);
        const remember = world.storage.hold({ context: 'background', area: 'local', method: 'get', key: 'vw_last_cleared' });
        chooseClear(settings, 'sync');
        await world.settle();
        expect(remember.count).toBe(1);
        world.storage.remoteChange({ set: { vw_meta: { version }, vw_0: [entry] } });
        await world.settle();
        remember.release();
        await world.settle();
        expect(toast(settings).error).toBe(true);
        expect(world.storage.sync.vw_0).toEqual([entry]);
        world.takeErrors(/try again|newer version|Failed to run sync diagnostics/, { kind: 'console.error' });
    });
});

describe('commands of the settings page', () => {
    // #21
    test('Clear Oldest that has to start over keeps what was marked since, also in the same second', async () => {
        const { world, settings } = await open();
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        tab.window.unwatchVideo(ID);
        await world.settle();
        const write = world.storage.hold({ context: 'background', area: 'local', method: 'set', key: WRITER });
        settings.fill('#clear-oldest-count', '1');
        settings.click('#clear-oldest');
        await world.settle();
        expect(write.count).toBe(1);
        await world.advance(50);
        tab.window.watchVideo(ID);
        await world.settle();
        world.storage.remoteChange({ set: { vw_1: packedAll({ ['w' + vid(4)]: T0 }) } });
        await world.settle();
        write.release();
        await world.advance(SYNCED);
        expect(historyOf(world.storage.local)).toHaveProperty(W);
        expect(syncOperations(world.storage.sync)).toEqual([W, 'w' + vid(4)].sort());
    });

    // #9, #21
    test('Force Pull reckons with a clear that couldn\'t be stored yet', async () => {
        const { world, settings } = await open();
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        world.storage.fail({ context: 'background', area: 'local', method: 'set', key: 'vw_last_cleared' }, 'disk busy');
        world.storage.remoteChange({ set: { vw_meta: CLEARED, vw_0: [] } });
        await world.settle();
        world.storage.remoteChange({ set: syncOf(WATCHED) });
        await world.settle();
        tab.window.watchVideo(vid(8));
        await world.settle();
        settings.click('#force-pull');
        await world.settle();
        expect(result(settings).kind).not.toBe('success');
        await world.advance(SYNCED);
        expect(Object.keys(historyOf(world.storage.local))).toEqual(['w' + vid(8)]);
    });

    // #21
    test('Clear Oldest that has to start over doesn\'t bring back what had lost to the one it removed', async () => {
        const { world, settings } = await open();
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        tab.window.unwatchVideo(ID);
        await world.settle();
        const remove = world.storage.hold({ context: 'background', area: 'local', method: 'remove' });
        settings.fill('#clear-oldest-count', '1');
        settings.click('#clear-oldest');
        await world.settle();
        expect(remove.count).toBe(1);
        const theirs = { ['w' + vid(4)]: world.now() + SECOND };
        world.storage.remoteChange({ set: { vw_1: packedAll(theirs) } });
        await world.settle();
        remove.release();
        await world.advance(SYNCED);
        expect(result(settings).kind).toBe('success');
        expectSameEverywhere(world, [tab], theirs);
    });

    // #2, #21
    test('a tab follows Force Pull also for a mark it hadn\'t heard was stored', async () => {
        const { world, settings } = await open({ [N]: T0 - HOUR });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const answer = world.storage.hold({ context: 'tab', area: 'local', method: 'set', key: W, stage: 'answer' });
        tab.window.watchVideo(ID);
        await world.settle();
        expect(answer.count).toBe(1);
        settings.click('#force-pull');
        await world.settle();
        expect(result(settings).kind).toBe('success');
        answer.release();
        await world.advance(SYNCED);
        expect(memoryHistory(tab)).toEqual(historyOf(world.storage.local));
    });

    // #21
    test('"Clear and propagate" fails when its time didn\'t stay in storage.sync', async () => {
        const { world, settings } = await open();
        const check = world.storage.hold({ context: 'background', area: 'sync', method: 'get', nth: 2 });
        chooseClear(settings, 'propagate');
        await world.settle();
        expect(check.count).toBe(1);
        world.storage.remoteChange({ set: { vw_meta: { version: 2 } } });
        check.release();
        await world.settle();
        expect(toast(settings).error).toBe(true);
        world.claimErrors(/while it was cleared, try again/, { kind: 'console.error' });
    });

    // #8, #9
    test('a mark right after "Clear and propagate", by a tab that hasn\'t heard of it, stays', async () => {
        const { world, settings } = await open();
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const event = world.storage.hold({ context: 'background', area: 'local', method: 'set', key: 'vw_last_cleared', stage: 'event', to: 'tab' });
        chooseClear(settings, 'propagate');
        await world.settle();
        expect(toast(settings).error).toBe(false);
        expect(event.count).toBe(1);
        tab.window.watchVideo(vid(10));
        await world.settle();
        event.release();
        await world.advance(SYNCED);

        const history = historyOf(world.storage.local);
        expect(Object.keys(history)).toEqual(['w' + vid(10)]);
        expectSameEverywhere(world, [tab], history);
    });

    // #14, #21
    test('a mark removed by "Clear" before its page heard it was stored leaves the page\'s memory too', async () => {
        const { world, settings } = await open();
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const answer = world.storage.hold({ context: 'tab', area: 'local', method: 'set', key: N, stage: 'answer' });
        tab.window.unwatchVideo(ID);
        await world.settle();
        expect(answer.count).toBe(1);
        chooseClear(settings, 'both');
        await world.settle();
        answer.release();
        await world.advance(SYNCED);

        expectSameEverywhere(world, [tab], {});
    });

    // #9, #12
    test('Import reckons with news in storage.sync that no pass has taken in yet', async () => {
        // a newer "unwatched" beats the backup
        const first = await open({ vw_last_cleared: CLEARED.clearedAt }, { vw_meta: CLEARED });
        first.world.storage.remoteChange({ set: syncOf({ [N]: T0 - 2 * SECOND }, { meta: CLEARED }) });
        await first.world.settle();
        importFile(first.settings, WATCHED);
        await first.world.settle();
        expect(toast(first.settings).text).toBe('Imported 1 video (0 synced)');
        expect(syncOperations(first.world.storage.sync)).toEqual([N]);

        // a clear doesn't take the backup imported after it
        const second = await open({}, {});
        second.world.storage.remoteChange({ set: { vw_meta: CLEARED } });
        await second.world.settle();
        importFile(second.settings, WATCHED);
        await second.world.settle();
        expect(toast(second.settings).error).toBe(false);
        expect(syncOperations(second.world.storage.sync)).toEqual([W]);
    });

    // #21
    test('Import changes nothing when storage.sync can\'t be read', async () => {
        const { world, settings } = await open();
        world.storage.fail({ context: 'background', area: 'sync', method: 'get' }, 'unreachable');
        importFile(settings, { [N]: T0 - 2 * SECOND });
        await world.advance(SYNCED);
        expect(historyOf(world.storage.local)).toEqual(WATCHED);
        expect(syncOperations(world.storage.sync)).toEqual([W]);
    });

    // #21
    test('Force Pull fails when storage.sync changed under it', async () => {
        const { world, settings } = await open();
        const read = world.storage.hold({ context: 'background', area: 'local', method: 'get', key: null });
        settings.click('#force-pull');
        await world.settle();
        expect(read.count).toBe(1);
        world.storage.remoteChange({ set: syncOf({ [N]: T0 - 2 * SECOND }) });
        read.release();
        await world.settle();
        expect(result(settings).kind).toBe('error');
        expect(result(settings).text).toContain('changed during the pull');
    });

    // #21
    test('a Force Pull that rejects what is in storage.sync changes neither store, later either', async () => {
        const { world, settings } = await open();
        const malformed = { vw_0: [...syncOf({ [N]: T0 - 2 * SECOND }).vw_0, 'garbage'] };
        world.storage.seed('sync', malformed);
        settings.click('#force-pull');
        await world.settle();
        expect(result(settings).kind).toBe('error');
        await world.advance(MINUTE);
        expect(world.storage.sync.vw_0).toEqual(malformed.vw_0);
        expect(historyOf(world.storage.local)).toEqual(WATCHED);
    });

    // #21
    test('Clear Oldest removes from storage.sync also what another device put back after "Clear sync"', async () => {
        const { world, settings } = await open();
        chooseClear(settings, 'sync');
        await world.advance(SYNCED);
        world.storage.remoteChange({ set: syncOf(WATCHED) });
        await world.advance(SYNCED);
        settings.fill('#clear-oldest-count', '1');
        settings.click('#clear-oldest');
        await world.advance(SYNCED);
        expect(result(settings).kind).toBe('success');
        expectSameEverywhere(world, [], {});
    });

    // #11
    test('Force Sync tells what is in storage.sync at its end', async () => {
        const { world, settings } = await open();
        const read = world.storage.hold({ context: 'background', area: 'local', key: null, method: 'get' });
        settings.click('#force-sync');
        await world.settle();
        expect(read.count).toBe(1);
        world.storage.remoteChange({ remove: ['vw_0'] });
        await world.settle();
        read.release();
        await world.settle();
        expect(result(settings).text).toMatch(/Synced 1 video/);
        expect(syncOperations(world.storage.sync)).toEqual([W]);
    });
});

describe('storage in the way', () => {
    // #6, #13
    test('settings full of characters Chrome counts six times don\'t keep the history out', async () => {
        const settings = { 'settings.hide.title.patterns': '<'.repeat(800) };
        const world = createWorld({ background: true, local: localHistory(7000), sync: { settings } });
        await world.advance(SYNCED);
        expect(syncCalls(world).map(call => call.error)).toEqual([null]);
        expect(syncOperations(world.storage.sync).length).toBeGreaterThan(4000);
    });

    // #10
    test('a mark that comes during a slow read keeps the alarm, should the background be stopped', async () => {
        const { world } = await open();
        const slow = world.storage.hold({ context: 'background', area: 'local', key: null, method: 'get', stage: 'answer' });
        const tab = await openFeed(world, 'tab');
        await world.advance(500);
        expect(slow.count).toBe(1);
        tab.window.unwatchVideo(ID);
        await world.advance(SECOND);
        const next = world.storage.hold({ context: 'background', area: 'sync', method: 'get' });
        slow.release();
        await world.settle();
        expect(next.count).toBe(1);
        world.stopBackground();
        next.drop();
        tab.close();
        await world.advance(2 * MINUTE + SYNCED);
        expect(syncOperations(world.storage.sync)).toEqual([N]);
    });

    // #13
    test('an error that is over but couldn\'t be taken back in storage is, soon', async () => {
        const { world } = await open({}, {});
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        world.storage.fail({ context: 'background', area: 'sync', method: 'set' }, 'offline');
        mark(tab, ID);
        await world.advance(SECOND);
        expect(world.storage.local[WRITER].error.message).toBe('offline');
        world.storage.fail({ context: 'background', area: 'local', method: 'set', key: WRITER, nth: 2 }, 'disk busy');
        await world.advance(2 * MINUTE);
        expect(syncOperations(world.storage.sync)).toEqual([W]);
        expect(world.storage.local[WRITER].error).toBeNull();
        expect(world.alarms).toEqual([]);
    });

    // #2, #7
    test('a page\'s older write that comes late leaves every page with what is stored', async () => {
        const { world } = await open({}, {});
        const [a, b] = [await openFeed(world, 'a'), await openFeed(world, 'b')];
        await world.advance(SYNCED);
        const late = world.storage.hold({ context: 'a', area: 'local', key: W, method: 'set' });
        mark(a, ID);
        await world.advance(1100);
        b.window.unwatchVideo(ID);
        await world.settle();
        b.window.watchVideo(ID);
        await world.settle();
        late.release();
        await world.advance(SYNCED);
        expectSameEverywhere(world, [a, b], historyOf(world.storage.local));
        expect(Object.keys(historyOf(world.storage.local))).toHaveLength(1);
    });

    // #23
    test('the popup doesn\'t take an entry without a time for this device\'s newer one', async () => {
        const world = createWorld({ background: true, local: WATCHED, sync: { vw_0: [N] } });
        const popup = await world.openPopup();
        await world.settle();
        expect(popup.$('#popup-sync').textContent).not.toBe('In sync');
    });
});
