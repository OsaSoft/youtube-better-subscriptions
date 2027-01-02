/**
 * The settings page's actions on the watch history, each a command the writer in the background runs,
 * and what the page and the popup say about it. Numbers in the names: the acceptance criteria of the
 * change; destructive-history.test.js (unit) has the details of #326.
 */

const {
    createWorld, SECOND, HOUR, T0, MINUTE, SYNCED, WRITER, vid, localHistory, packed, syncOf, historyOf, syncHistory, syncOperations,
    memoryHistory, background, openFeed, openWatchPage, mark, unmark, syncCalls, lastOpId, expectSameEverywhere,
    chooseClear, importFile, toast, result,
} = require('./helpers');

const [ONE, TWO, THREE] = ['testVid_001', 'testVid_006', 'testVid_007'];

// 10 videos in both stores, 5 only here, 5 only in sync
const SHARED = localHistory(10);
const ONLY_LOCAL = localHistory(5, { start: 100, newest: T0 - 200 * HOUR });
const ONLY_SYNC = localHistory(5, { start: 200, newest: T0 - 300 * HOUR });
const LOCAL = { ...SHARED, ...ONLY_LOCAL };
const SYNC = { ...SHARED, ...ONLY_SYNC };
const ALL = { ...LOCAL, ...SYNC };
const IMPORT = { ['w' + vid(900)]: T0 - 5 * HOUR, ['n' + vid(0)]: T0 - SECOND };
const sorted = history => Object.keys(history).sort();

// The settings page on the stores above, before the writer has merged them
async function openWithStores() {
    const world = createWorld({ local: LOCAL, sync: syncOf(SYNC) });
    const settings = await world.openSettings();
    await world.settle();
    world.startBackground();
    return { world, settings };
}

const actions = {
    'Force Sync': {
        run: settings => settings.click('#force-sync'),
        says: settings => ({ ...result(settings), ok: result(settings).kind === 'success' }),
        after: { local: ALL, sync: ALL },
        success: 'Synced 20 videos to cloud storage',
    },
    'Import': {
        run: settings => importFile(settings, IMPORT),
        says: settings => ({ ...toast(settings), ok: !toast(settings).error }),
        after: (() => {
            const merged = { ...ALL, ...IMPORT };
            delete merged['w' + vid(0)];
            return { local: merged, sync: merged };
        })(),
        success: 'Imported 2 videos successfully',
    },
    'Clear both': {
        run: settings => chooseClear(settings, 'both'),
        says: settings => ({ ...toast(settings), ok: !toast(settings).error }),
        after: { local: {}, sync: {} },
        success: 'Cleared local and sync watched video data',
    },
    'Clear and propagate': {
        run: settings => chooseClear(settings, 'propagate'),
        says: settings => ({ ...toast(settings), ok: !toast(settings).error }),
        after: { local: {}, sync: {} },
        success: 'Cleared all (propagated to synced devices) watched video data',
    },
    'Clear sync only': {
        run: settings => chooseClear(settings, 'sync'),
        says: settings => ({ ...toast(settings), ok: !toast(settings).error }),
        after: { local: LOCAL, sync: {} },
        success: 'Cleared sync watched video data',
    },
    'Clear local only': {
        run: settings => chooseClear(settings, 'local'),
        says: settings => ({ ...toast(settings), ok: !toast(settings).error }),
        after: { local: {}, sync: SYNC },
        success: 'Cleared local watched video data',
    },
    'Force Pull': {
        run: settings => settings.click('#force-pull'),
        says: settings => ({ ...result(settings), ok: result(settings).kind === 'success' }),
        after: { local: SYNC, sync: SYNC },
        success: 'Pulled 15 videos from sync storage',
    },
    'Clear Oldest': {
        run: settings => {
            settings.fill('#clear-oldest-count', '7');
            settings.click('#clear-oldest');
        },
        says: settings => ({ ...result(settings), ok: result(settings).kind === 'success' }),
        after: (() => {
            // the oldest of both stores together
            const kept = Object.fromEntries(Object.entries(ALL).sort((a, b) => b[1] - a[1]).slice(0, 13));
            return { local: kept, sync: kept };
        })(),
        success: 'Cleared 7 oldest videos. Quota freed up.',
    },
};
const names = Object.keys(actions);

// #11, #21
describe.each(names)('%s', name => {
    const action = actions[name];

    test('does what it says, and the message stays after the counts were read again', async () => {
        const { world, settings } = await openWithStores();
        action.run(settings);
        await world.settle();

        expect(action.says(settings)).toMatchObject({ ok: true, text: action.success });
        expect(historyOf(world.storage.local)).toEqual(action.after.local);
        expect(syncHistory(world.storage.sync)).toEqual(action.after.sync);
        expect(settings.$('#sync-video-count').textContent).toBe(String(sorted(action.after.sync).length));
        expect(settings.$('#local-video-count').textContent).toBe(String(sorted(action.after.local).length));
    });

    // each storage call the writer makes for it, failing in turn
    async function callsOf() {
        const { world, settings } = await openWithStores();
        const since = lastOpId(world);
        action.run(settings);
        await world.settle();
        return world.storage.ops({ context: 'background' }).filter(op => op.id > since).map(op => op.area + '.' + op.method);
    }

    test('any of its storage calls failing: never a success that isn\'t one, nothing else is lost', async () => {
        const calls = await callsOf();
        expect(calls.length).toBeGreaterThan(3);
        for (let nth = 1; nth <= calls.length; nth++) {
            const label = name + ', call ' + nth + ' (' + calls[nth - 1] + ')';
            const { world, settings } = await openWithStores();
            world.storage.fail({ context: 'background', nth }, 'Injected');
            action.run(settings);
            await world.settle();
            world.takeErrors(/Injected/, { context: 'settings' });

            const { ok, text } = action.says(settings);
            const now = { local: sorted(historyOf(world.storage.local)), sync: syncOperations(world.storage.sync) };
            if (ok) {
                expect({ label, ...now }).toEqual({ label, local: sorted(action.after.local), sync: sorted(action.after.sync) });
                expect(text).toBe(action.success);
            } else {
                expect({ label, text }).toEqual({ label, text: expect.stringContaining('Injected') });
            }
            // whatever is done by itself afterwards: no video goes that the action doesn't remove, none
            // comes that wasn't there
            const kept = sorted(action.after.local).filter(key => key in LOCAL);
            const possible = new Set([...sorted(ALL), ...(name === 'Import' ? sorted(IMPORT) : [])]);
            for (const wait of [SYNCED, 2 * MINUTE]) {
                await world.advance(wait);
                const local = sorted(historyOf(world.storage.local));
                expect({ label, missing: kept.filter(key => !local.includes(key) && !(name === 'Import' && key === 'w' + vid(0))) }).toEqual({ label, missing: [] });
                expect({ label, strange: local.filter(key => !possible.has(key)) }).toEqual({ label, strange: [] });
            }
        }
    });

    test('no background, or one that is stopped half-way, is a failure and not a success', async () => {
        const alone = createWorld({ local: LOCAL, sync: syncOf(SYNC) });
        const page = await alone.openSettings();
        await alone.settle();
        action.run(page);
        await alone.settle();
        alone.takeErrors(/Receiving end does not exist/);
        expect(action.says(page)).toMatchObject({ ok: false, text: expect.stringContaining('Receiving end does not exist') });
        expect(historyOf(alone.storage.local)).toEqual(LOCAL);
        expect(syncHistory(alone.storage.sync)).toEqual(SYNC);

        const { world, settings } = await openWithStores();
        const gate = world.storage.hold({ context: 'background', nth: 3 });
        action.run(settings);
        await world.settle();
        expect(gate.held).toHaveLength(1);
        world.stopBackground();
        gate.drop();
        await world.settle();
        world.takeErrors(/channel closed/);
        expect(action.says(settings)).toMatchObject({ ok: false, text: expect.stringContaining('channel closed') });
        // and it can be pressed again
        action.run(settings);
        await world.settle();
        expect(action.says(settings)).toMatchObject({ ok: true });
    });
});

describe('waiting for the write limits', () => {
    // the counters of an hour in which the most was written
    const minute = Math.floor(T0 / MINUTE);
    const used = { [WRITER]: { calls: { [minute - 30]: 1500 } } };

    async function openAtTheLimit(extra = {}) {
        const world = createWorld({ background: true, local: { ...LOCAL, ...used, ...extra }, sync: syncOf(SHARED) });
        const settings = await world.openSettings();
        await world.settle();
        return { world, settings };
    }

    // #11
    test('Force Sync says it is not written yet, and it is once there is room', async () => {
        const { world, settings } = await openAtTheLimit();
        settings.click('#force-sync');
        await world.settle();
        const waiting = /^Not written to sync storage yet: the browser limits how often it can be written/;
        expect(result(settings)).toEqual({ kind: 'warning', text: expect.stringMatching(waiting) });
        expect(syncCalls(world)).toEqual([]);

        const later = await world.openSettings({ name: 'later' });
        await world.settle();
        expect(later.$('#sync-result').textContent).toMatch(waiting);

        await world.advance(32 * MINUTE);
        expect(syncHistory(world.storage.sync)).toEqual(LOCAL);
        expect(world.storage.local[WRITER].error).toBeNull();
    });

    // #11, #12
    test('Import says the videos are here and not in sync yet', async () => {
        const { world, settings } = await openAtTheLimit();
        importFile(settings, IMPORT);
        await world.settle();
        expect(toast(settings)).toEqual({ error: true, text: expect.stringMatching(/^Imported on this device, but not written to sync storage yet\. It will be retried: too many writes/) });
        expect(historyOf(world.storage.local)).toMatchObject(IMPORT);

        await world.advance(32 * MINUTE);
        expect(syncHistory(world.storage.sync)).toMatchObject(IMPORT);
    });

    test.each(['Clear both', 'Clear and propagate', 'Clear Oldest'])('%s changes nothing', async name => {
        const { world, settings } = await openAtTheLimit();
        actions[name].run(settings);
        await world.settle();
        world.takeErrors(/too many writes/);
        expect(actions[name].says(settings)).toMatchObject({ ok: false, text: expect.stringContaining('too many writes to sync storage, wait') });
        expect(historyOf(world.storage.local)).toEqual(LOCAL);
        expect(syncHistory(world.storage.sync)).toEqual(SHARED);
    });
});

describe('Force Sync and Import tell the numbers', () => {
    // #11
    test('Force Sync of a history that is there already writes nothing and says how many there are', async () => {
        const world = createWorld({ background: true, local: SHARED, sync: syncOf(SHARED) });
        const settings = await world.openSettings();
        await world.settle();
        settings.click('#force-sync');
        await world.settle();

        expect(result(settings)).toEqual({ kind: 'success', text: 'Synced 10 videos to cloud storage' });
        expect(syncCalls(world)).toEqual([]);
    });

    // #12
    test('Import: some lose to newer operations, one is known already', async () => {
        const local = { ['n' + vid(1)]: T0 - HOUR, ['w' + vid(2)]: T0 - HOUR };
        const world = createWorld({ background: true, local });
        const settings = await world.openSettings();
        await world.settle();
        importFile(settings, {
            ['w' + vid(1)]: T0 - 2 * HOUR, // unwatched since
            ['w' + vid(2)]: T0 - 3 * HOUR, // watched again since: it is in sync all the same
            ['w' + vid(3)]: T0 - 4 * HOUR,
        });
        await world.settle();

        expect(toast(settings)).toEqual({ error: false, text: 'Imported 3 videos (2 synced)' });
        expectSameEverywhere(world, [], { ['n' + vid(1)]: T0 - HOUR, ['w' + vid(2)]: T0 - HOUR, ['w' + vid(3)]: T0 - 4 * HOUR });
    });

    // #9, #12
    test('Import of a backup from before a propagated clear brings it back, in its order, but not over what was marked since', async () => {
        const world = createWorld({ background: true, local: localHistory(3), sync: syncOf(localHistory(3)) });
        const settings = await world.openSettings();
        await world.advance(SYNCED);
        chooseClear(settings, 'propagate');
        await world.advance(SYNCED);
        const clearedAt = world.storage.local.vw_last_cleared;
        await world.advance(HOUR);
        const tab = await openFeed(world, 'tab');
        mark(tab, ONE);
        unmark(tab, ONE);
        await world.advance(SYNCED);

        importFile(settings, { ...localHistory(3), ['w' + ONE]: T0 - 5 * HOUR });
        await world.settle();

        expect(toast(settings)).toEqual({ error: false, text: 'Imported 4 videos (3 synced)' });
        const history = historyOf(world.storage.local);
        expect(sorted(history)).toEqual(sorted({ ...localHistory(3), ['n' + ONE]: 0 }));
        const times = Object.keys(localHistory(3)).sort((a, b) => localHistory(3)[a] - localHistory(3)[b]).map(key => history[key]);
        expect(times).toEqual([...times].sort((a, b) => a - b));
        expect(new Set(times).size).toBe(3);
        expect(times[0]).toBeGreaterThan(clearedAt);
        expect(times[2]).toBeLessThanOrEqual(world.now());
        expectSameEverywhere(world, [tab], history);
    });

    // #12
    test('Import of more than fits', async () => {
        const world = createWorld({ background: true });
        const tab = await openFeed(world, 'tab');
        const settings = await world.openSettings();
        await world.advance(SYNCED);
        const file = localHistory(7000);
        const since = lastOpId(world);
        importFile(settings, file);
        await world.settle();

        const held = syncOperations(world.storage.sync).length;
        expect(held).toBeGreaterThan(4000);
        expect(toast(settings)).toEqual({ error: false, text: `Imported 7,000 videos (${held.toLocaleString('en')} synced)` });
        expect(settings.$('#sync-result').textContent).toContain((7000 - held).toLocaleString('en') + ' videos not synced due to storage quota limit');
        expect(memoryHistory(tab)).toEqual(file);
        expect(world.storage.ops({ context: 'background', area: 'local' }).filter(op => op.id > since).length).toBeLessThan(10);
    });
});

describe('with YouTube tabs open and marking', () => {
    // #21: work recorded before the action, a mark while it runs and one after it
    test.each(['both', 'propagate', 'sync', 'local'])('Clear (%s)', async scope => {
        const world = createWorld({ background: true, local: LOCAL, sync: syncOf(LOCAL) });
        const tab = await openFeed(world, 'tab');
        const watchPage = await openWatchPage(world, THREE);
        await world.advance(SYNCED);
        const settings = await world.openSettings();
        await world.settle();

        // recorded and not synced yet
        mark(tab, ONE);
        await world.settle();
        const running = world.storage.hold({ context: 'background', area: scope === 'local' ? 'local' : 'sync', method: 'remove' });
        chooseClear(settings, scope);
        await world.settle();
        expect(running.held).toHaveLength(1);
        watchPage.window.watchVideo(vid(777));
        await world.settle();
        running.release();
        await world.settle();
        expect(toast(settings)).toMatchObject({ error: false });
        mark(tab, TWO);
        await world.advance(3 * SYNCED);

        const now = historyOf(world.storage.local);
        const news = ['w' + TWO, 'w' + vid(777)];
        const expected = {
            both: news,
            propagate: news,
            // the next mark brings local back into sync
            sync: [...sorted(LOCAL), 'w' + ONE, 'w' + THREE, ...news],
            // and the open tabs read sync again, as before
            local: [...sorted(LOCAL), 'w' + THREE, ...news],
        }[scope].sort();
        expect(sorted(now)).toEqual(expected);
        expectSameEverywhere(world, [tab], now);
    });

    // #21
    test('Sync only: sync stays empty until the next mark or Force Sync, whatever else happens', async () => {
        const world = createWorld({ background: true, local: LOCAL, sync: syncOf(LOCAL) });
        await openFeed(world, 'tab');
        const settings = await world.openSettings();
        await world.advance(SYNCED);
        chooseClear(settings, 'sync');
        await world.settle();

        world.stopBackground();
        world.startBackground().startup();
        await openFeed(world, 'another');
        await world.advance(3 * MINUTE);
        expect(syncOperations(world.storage.sync)).toEqual([]);
        expect(historyOf(world.storage.local)).toEqual(LOCAL);

        settings.click('#force-sync');
        await world.settle();
        expect(result(settings).text).toBe('Synced 15 videos to cloud storage');
        expect(syncHistory(world.storage.sync)).toEqual(LOCAL);
    });

    // #21
    test('Local only: local is empty, and synced history comes back when a YouTube page next loads', async () => {
        const world = createWorld({ background: true, local: LOCAL, sync: syncOf(LOCAL) });
        await world.advance(SYNCED);
        const settings = await world.openSettings();
        // the browser stopped the background meanwhile: the command itself starts it
        world.stopBackground();
        chooseClear(settings, 'local');
        await world.settle();
        expect(toast(settings)).toMatchObject({ error: false });
        await world.advance(MINUTE);
        // the browser is started again, and another device sends something
        world.stopBackground();
        world.startBackground().startup();
        await world.advance(MINUTE);
        world.storage.remoteChange({ set: { vw_2: [packed('w' + vid(300), T0 - HOUR)] } });
        await world.advance(MINUTE);
        expect(historyOf(world.storage.local)).toEqual({});
        expect(world.alarms).toEqual([]);

        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        expectSameEverywhere(world, [tab], { ...LOCAL, ['w' + vid(300)]: T0 - HOUR });
    });

    // #21
    test('Propagate sets the time of the clear for the other devices', async () => {
        const world = createWorld({ background: true, local: { ...LOCAL, vw_last_cleared: T0 + HOUR }, sync: syncOf({ ['w' + vid(5)]: T0 + 2 * HOUR }) });
        const settings = await world.openSettings();
        await world.settle();
        chooseClear(settings, 'propagate');
        await world.settle();

        // later than one from the future
        expect(world.storage.sync).toEqual({ vw_meta: { version: 2, clearedAt: T0 + HOUR + 1 } });
        expect(world.storage.local.vw_last_cleared).toBe(T0 + HOUR + 1);
    });

    // #21
    test('Force Pull: exactly what sync has, and later marks on top', async () => {
        const world = createWorld({ background: true, local: LOCAL, sync: syncOf(LOCAL) });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const settings = await world.openSettings();
        await world.settle();
        mark(tab, ONE);
        await world.settle();
        // the other device's version of it, not merged yet
        world.storage.seed('sync', { vw_1: [], ...syncOf(SYNC) });
        settings.click('#force-pull');
        await world.settle();
        expect(result(settings)).toEqual({ kind: 'success', text: 'Pulled 15 videos from sync storage' });
        expect(memoryHistory(tab)).toEqual(SYNC);
        expect(historyOf(world.storage.local)).toEqual(SYNC);

        mark(tab, TWO);
        await world.advance(SYNCED);
        expectSameEverywhere(world, [tab], { ...SYNC, ['w' + TWO]: world.storage.local['w' + TWO] });
    });

    // #21
    test('Clear Oldest: gone from both stores and the tabs, for good', async () => {
        const world = createWorld({ background: true, local: LOCAL, sync: { ...syncOf(SYNC), settings: { 'settings.hide.watched.default': false } } });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const settings = await world.openSettings();
        await world.settle();
        mark(tab, ONE);
        settings.fill('#clear-oldest-count', '7');
        settings.click('#clear-oldest');
        await world.settle();
        expect(result(settings)).toEqual({ kind: 'success', text: 'Cleared 7 oldest videos. Quota freed up.' });
        mark(tab, TWO);
        await world.advance(SYNCED);
        unmark(tab, TWO);
        await world.advance(3 * SYNCED);

        const now = historyOf(world.storage.local);
        const { ['w' + ONE]: markedOne, ['n' + TWO]: unmarkedTwo, ...rest } = now;
        expect([typeof markedOne, typeof unmarkedTwo]).toEqual(['number', 'number']);
        expect(rest).toEqual(actions['Clear Oldest'].after.local);
        expectSameEverywhere(world, [tab], now);
    });
});

describe('what is shown', () => {
    // #22
    test('Export has the winning operations with their times and nothing else', async () => {
        const local = { ['w' + vid(1)]: T0 - 2 * HOUR, ['n' + vid(1)]: T0 - HOUR, [vid(2)]: T0 - HOUR + 7, ['w' + vid(3)]: T0 - 9 * HOUR, vw_last_cleared: T0 - 8 * HOUR, vw_dirty: 'x', other: 1 };
        const world = createWorld({ local });
        const settings = await world.openSettings();
        await world.settle();
        const files = [];
        settings.document.addEventListener('click', event => {
            if (event.target.matches('a[download]')) {
                event.preventDefault();
                files.push(JSON.parse(decodeURIComponent(event.target.href.split(',')[1])));
            }
        });
        settings.click(settings.document.getElementById('watched.export'));
        await world.settle();

        expect(files).toEqual([{ ['n' + vid(1)]: T0 - HOUR, ['w' + vid(2)]: T0 - HOUR + 7 }]);
        expect(toast(settings)).toEqual({ error: false, text: 'Exported 2 videos' });
    });

    // #23
    test.each(['sync', 'local'])('%s storage that can\'t be read is not shown as 0 or "In sync"', async area => {
        const world = createWorld({ local: LOCAL, sync: syncOf(SYNC) });
        world.storage.fail({ area, method: 'get', key: null, times: 2 }, 'Cannot read');
        const settings = await world.openSettings();
        const popup = await world.openPopup();
        await world.settle();
        world.claimErrors(/Failed to run sync diagnostics|Cannot read/);

        expect(['#sync-storage-usage', '#sync-video-count', '#local-video-count'].map(id => settings.$(id).textContent)).toEqual(['Error', 'Error', 'Error']);
        expect(['#popup-stored', '#popup-sync'].map(id => popup.$(id).textContent)).toEqual(['Unavailable', 'Unavailable']);
    });

    // #23: as many videos on both sides, but not the same
    test('the popup doesn\'t say "In sync" while something here is missing in sync', async () => {
        const world = createWorld({ local: LOCAL, sync: syncOf(SYNC) });
        const popup = await world.openPopup();
        await world.settle();
        expect(popup.$('#popup-sync').textContent).toBe('5 not synced yet');
        popup.close();

        world.startBackground();
        await world.advance(SYNCED);
        const later = await world.openPopup();
        await world.settle();
        expect(later.$('#popup-sync').textContent).toBe('In sync');
        expect(later.$('#popup-stored').textContent).toBe('20');
    });
});

describe('who may give commands', () => {
    test('a YouTube tab may only wake the writer', async () => {
        const world = createWorld({ background: true, local: LOCAL, sync: syncOf(LOCAL) });
        const tab = await openFeed(world, 'tab');
        await world.advance(SYNCED);
        const answers = {};
        for (const command of ['clear', 'import', 'sync', 'forcePull', 'clearOldest', 'constructor', 'wake', 'reconcile']) {
            tab.window.messageHistoryWriter(command, { scope: 'both', count: 5, operations: IMPORT }).then(answer => { answers[command] = answer.ok; });
        }
        await world.advance(SYNCED);

        expect(answers).toEqual({ clear: false, import: false, sync: false, forcePull: false, clearOldest: false, constructor: false, wake: true, reconcile: true });
        expectSameEverywhere(world, [tab], LOCAL);
    });

    test('the arguments are checked again', async () => {
        const world = createWorld({ background: true, local: LOCAL, sync: syncOf(LOCAL) });
        const settings = await world.openSettings();
        await world.advance(SYNCED);
        const wrong = [
            ['clear', {}], ['clear', { scope: 'all' }], ['clearOldest', { count: '5' }], ['clearOldest', { count: 0 }], ['clearOldest', {}],
            ['import', {}], ['import', { operations: {} }], ['import', { operations: { settings: 5000 } }], ['import', { operations: { ['w' + vid(1)]: '5' } }],
        ];
        const errors = [];
        for (const [command, args] of wrong) {
            settings.window.runHistoryCommand(command, args).then(() => errors.push('accepted'), error => errors.push(error.message));
        }
        await world.advance(SYNCED);

        expect(errors).toHaveLength(wrong.length);
        expect(errors).not.toContain('accepted');
        expectSameEverywhere(world, [], LOCAL);
        expect(background(world).console.warn.length).toBe(wrong.length);
    });
});

test('the entries used here are packed as sync storage has them', () => {
    expect(syncOf(IMPORT).vw_0).toEqual([packed('n' + vid(0), T0 - SECOND), packed('w' + vid(900), T0 - 5 * HOUR)]);
});
