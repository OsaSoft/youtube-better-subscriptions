/**
 * The data-loss findings of the December 2026 code audit, each as a scenario on the page harness:
 * real pages, shared asynchronous storage, the virtual clock. A finding still in the shipped code
 * is a knownBug(): it passes while the bug is there and fails once it is fixed. The ones marked
 * test() were fixed and stay as regression tests.
 *
 * Each scenario checks its own steps with expect() before the final expectation, so a known bug
 * fails for the reason its name gives and not because the scenario stopped working.
 */

const { createWorld, knownBug } = require('..');
const {
    SECOND, HOUR, T0, FEED_URL, vid, localHistory, packed, syncOf, historyOf, syncOperations, syncHistory,
    card, eye,
} = require('./helpers');

const SETTINGS = 'settings';
const SETTINGS_CACHE = 'settings_cache';
// a mark, or another device's change, has been through the writer by then
const SYNCED = 5000;
const FEED = 'subscription-feed-2026.html';

describe('(i) two tabs mark different videos at the same moment', () => {
    const FIRST = 'testVid_001';
    const SECOND_VIDEO = 'testVid_006';

    async function scenario() {
        const world = createWorld({ background: true });
        const tabA = await world.openTab(FEED_URL, { name: 'tabA', fixture: FEED });
        const tabB = await world.openTab(FEED_URL, { name: 'tabB', fixture: FEED });
        await world.advance(SYNCED);
        expect(tabA.get('watchedVideosLoaded')).toBe(true);
        expect(tabB.get('watchedVideosLoaded')).toBe(true);
        expect(syncOperations(world.storage.sync)).toEqual([]);

        // both write before either hears of the other's
        const writeA = world.storage.hold({ context: 'tabA', area: 'local', method: 'set', key: 'w' + FIRST });
        const writeB = world.storage.hold({ context: 'tabB', area: 'local', method: 'set', key: 'w' + SECOND_VIDEO });
        tabA.click(eye(card(tabA, FIRST)));
        tabB.click(eye(card(tabB, SECOND_VIDEO)));
        await world.settle();
        expect(writeA.held).toHaveLength(1);
        expect(writeB.held).toHaveLength(1);

        writeA.release();
        writeB.release();
        await world.settle();
        expect(Object.keys(historyOf(world.storage.local))).toEqual(['w' + FIRST, 'w' + SECOND_VIDEO]);
        // everything that happens by itself
        await world.advance(10 * SECOND);
        return { world, tabA };
    }

    // audit (i), fixed by the single history writer
    test('both videos are in sync storage once both tabs have marked', async () => {
        const { world } = await scenario();
        const writes = world.storage.ops({ area: 'sync', method: 'set' });
        expect(writes.map(op => [op.context, op.error])).toEqual([['background', null]]);
        expect(syncOperations(world.storage.sync)).toEqual(['w' + FIRST, 'w' + SECOND_VIDEO]);
    });

    test('a later mark is added to them', async () => {
        const { world, tabA } = await scenario();
        const THIRD = 'testVid_007';

        tabA.click(eye(card(tabA, THIRD)));
        await world.advance(SYNCED);

        expect(syncOperations(world.storage.sync)).toEqual(['w' + FIRST, 'w' + SECOND_VIDEO, 'w' + THIRD]);
    });
});

describe('(ii) Force Sync right after the page opened', () => {
    const local = localHistory(5);

    async function scenario() {
        const world = createWorld({ local, background: true });
        const settings = await world.openSettings();
        await world.settle();
        expect(syncOperations(world.storage.sync)).toEqual([]);

        // what the result line says over time (the diagnostics replace it at the end), each with
        // the number of videos sync storage held at that moment
        const result = settings.$('#sync-result');
        const said = [];
        new settings.window.MutationObserver(() => {
            const entry = { className: result.className, text: result.textContent, inSync: syncOperations(world.storage.sync).length };
            if (JSON.stringify(said[said.length - 1]) !== JSON.stringify(entry)) {
                said.push(entry);
            }
        }).observe(result, { attributes: true, childList: true, characterData: true, subtree: true });

        settings.click('#force-sync');
        await world.settle();
        expect(said.length).toBeGreaterThan(0);
        expect(said[0].className).toContain('sync-result--info');
        await world.advance(SYNCED);
        expect(syncOperations(world.storage.sync)).toEqual(Object.keys(local).sort());
        // everything the page ever called a success
        const successes = said.filter(entry => entry.className.includes('sync-result--success'));
        expect(successes.length).toBeGreaterThan(0);
        return { world, settings, successes };
    }

    // audit (ii), fixed by the single history writer
    test('success is not reported before the history is in sync storage', async () => {
        const { successes } = await scenario();
        expect(successes.map(entry => entry.inSync)).toEqual(successes.map(() => 5));
    });

    // audit (ii), the count, fixed by the single history writer
    test('the success message says how many videos were synced', async () => {
        const { successes } = await scenario();
        expect(successes[0].text).toMatch(/\b5\b/);
    });
});

describe('(iii) the same operation arrives again with a newer time', () => {
    const VIDEO = vid(1);
    const T1 = T0 - 3 * HOUR;
    const T2 = T0 - 2 * HOUR;
    const T3 = T0 - 1 * HOUR;

    async function scenario() {
        const local = { ['w' + VIDEO]: T1 };
        const world = createWorld({ local, sync: syncOf(local), background: true });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.advance(SYNCED);
        expect(tab.get('watchedVideosLoaded')).toBe(true);

        // another device watched it again at T3 ...
        world.storage.remoteChange({ set: { vw_0: [packed('w' + VIDEO, T3)] } });
        await world.advance(SYNCED);
        expect(Object.keys(historyOf(world.storage.local))).toEqual(['w' + VIDEO]);

        // ... and a third device, which hadn't heard of that, syncs its older "unwatched" of T2
        world.storage.remoteChange({ set: { vw_0: [packed('n' + VIDEO, T2)] } });
        await world.advance(SYNCED);
        return { world, tab };
    }

    // audit (iii), fixed by the single history writer
    test('the newer "watched" outlives an older "unwatched" that arrives later', async () => {
        const { world } = await scenario();
        expect(Object.keys(historyOf(world.storage.local))).toEqual(['w' + VIDEO]);
    });

    test('an "unwatched" newer than every "watched" does win', async () => {
        const local = { ['w' + VIDEO]: T1 };
        const world = createWorld({ local, sync: syncOf(local), background: true });
        await world.openTab(FEED_URL, { fixture: FEED });
        await world.advance(SYNCED);

        world.storage.remoteChange({ set: { vw_0: [packed('n' + VIDEO, T2)] } });
        await world.advance(SYNCED);

        expect(historyOf(world.storage.local)).toEqual({ ['n' + VIDEO]: T2 });
    });
});

describe('(iv) a clear from another device arrives', () => {
    const BEFORE = vid(1);
    const AFTER = vid(2);
    const CLEARED_AT = T0 - 2 * HOUR;

    async function scenario() {
        // one video watched before the other device cleared its history, one after
        const local = { ['w' + BEFORE]: CLEARED_AT - HOUR, ['w' + AFTER]: CLEARED_AT + HOUR };
        const world = createWorld({ local, sync: syncOf(local), background: true });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.advance(SYNCED);
        expect(Object.keys(historyOf(tab.get('watchedVideos')))).toEqual(['w' + BEFORE, 'w' + AFTER]);

        world.storage.remoteChange({ set: { vw_meta: { version: 2, clearedAt: CLEARED_AT }, vw_0: [] } });
        await world.advance(SYNCED);
        // the clear was applied: the older video is gone and the device remembers the clear
        expect(world.storage.local).not.toHaveProperty('w' + BEFORE);
        expect(world.storage.local.vw_last_cleared).toBe(CLEARED_AT);
        return { world, tab };
    }

    // audit (iv), fixed by the single history writer
    test('a video watched after the clear stays', async () => {
        const { world, tab } = await scenario();
        expect({ storage: historyOf(world.storage.local), memory: historyOf(tab.get('watchedVideos')) }).toEqual({
            storage: { ['w' + AFTER]: CLEARED_AT + HOUR },
            memory: { ['w' + AFTER]: CLEARED_AT + HOUR },
        });
    });
});

describe('(v) the settings form was rendered from the cache', () => {
    const KEY = 'settings.hide.shorts';

    async function scenario() {
        // this device's cache is older than what another device saved
        const world = createWorld({
            local: { [SETTINGS_CACHE]: { [KEY]: false } },
            sync: { [SETTINGS]: { [KEY]: true } },
        });
        // the loader's read of sync (callback form; pages/i18n.js reads the same key with a promise)
        const syncRead = world.storage.hold({ context: 'settings', area: 'sync', method: 'get', key: SETTINGS, form: 'callback' });
        const settings = await world.openSettings();
        await world.settle();
        // the form shows the cached value
        expect(settings.$('.settings-list').classList.contains('hidden')).toBe(false);
        expect(settings.document.getElementById(KEY).checked).toBe(false);

        syncRead.release();
        await world.settle();
        // the page took the synced settings over
        expect(settings.get('settings')[KEY]).toBe(true);
        expect(world.storage.local[SETTINGS_CACHE][KEY]).toBe(true);

        // the user changes something else and saves
        settings.fill(settings.document.getElementById('settings.hide.lives'), true);
        settings.click('#settings-save');
        await world.settle();
        expect(world.storage.sync[SETTINGS]['settings.hide.lives']).toBe(true);
        return { world, settings };
    }

    // audit (v), fixed
    test('Save keeps the newer synced value of a field the user did not touch', async () => {
        const { world } = await scenario();
        expect(world.storage.sync[SETTINGS][KEY]).toBe(true);
    });
});

describe('(vi) two settings pages add a channel exception at the same moment', () => {
    const EXCEPTIONS = 'channel_exceptions';

    async function scenario() {
        const world = createWorld();
        const first = await world.openSettings({ name: 'settingsA' });
        const second = await world.openSettings({ name: 'settingsB' });
        await world.settle();

        // both have read the (empty) list before either writes
        const writeA = world.storage.hold({ context: 'settingsA', area: 'sync', method: 'set', key: EXCEPTIONS });
        const writeB = world.storage.hold({ context: 'settingsB', area: 'sync', method: 'set', key: EXCEPTIONS });
        first.fill('#channel-exceptions-input', '@first');
        first.click('#channel-exceptions-add');
        second.fill('#channel-exceptions-input', '@second');
        second.click('#channel-exceptions-add');
        await world.settle();
        // each read the empty list and is about to write its own channel
        const reads = world.storage.ops({ area: 'sync', method: 'get', key: EXCEPTIONS }).slice(-2);
        expect(reads.map(op => [op.context, op.applied, op.error])).toEqual([['settingsA', true, null], ['settingsB', true, null]]);
        expect(writeA.held.map(op => op.items)).toEqual([{ [EXCEPTIONS]: ['@first'] }]);
        expect(writeB.held.map(op => op.items)).toEqual([{ [EXCEPTIONS]: ['@second'] }]);

        writeA.release();
        writeB.release();
        await world.settle();
        expect(world.storage.ops({ area: 'sync', method: 'set', key: EXCEPTIONS }).map(op => op.error)).toEqual([null, null]);
        return { world, first, second };
    }

    knownBug('audit (vi)', 'both channels are on the list', scenario, ({ world }) => {
        expect([...world.storage.sync[EXCEPTIONS]].sort()).toEqual(['@first', '@second']);
    });
});

describe('(vii) first install: the first read of sync storage', () => {
    const FIRST_READ = { context: 'tab1', area: 'sync', method: 'get', key: SETTINGS, form: 'callback' };
    const SYNC_TIMEOUT = 2000;

    async function scenario() {
        // nothing stored: no settings cache
        const world = createWorld();
        world.storage.fail(FIRST_READ, 'Sync is unavailable');
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.settle();
        expect(world.storage.ops(FIRST_READ)[0].error).toBe('Sync is unavailable');
        // well past the loader's own timeout for a sync that doesn't answer
        await world.advance(3 * SYNC_TIMEOUT);
        // the crash this finding is about, and no other error: anything else fails the test
        const crashes = world.takeErrors(/TypeError: Cannot read properties of undefined \(reading 'settings'\)/, { context: 'tab1', kind: 'uncaught' });
        if (crashes.length === 0) {
            // without the crash the extension must be up, on the defaults: anything less is another bug
            expect(tab.get('settingsLoaded')).toBe(true);
            expect(tab.get('settings')['settings.hide.watched.default']).toBe(true);
            expect(tab.$$('[id^="osasoft-better-subscriptions_"]').length).toBeGreaterThan(0);
        }
        return { world, tab, crashes };
    }

    // audit (vii), fixed
    test('a failing read still starts the extension, with the default settings', async () => {
        const { crashes } = await scenario();
        expect(crashes.map(entry => entry.text)).toEqual([]);
    });

    test('a read that never answers falls back to the defaults after 2 s', async () => {
        const world = createWorld();
        world.storage.drop(FIRST_READ);
        const tab = await world.openTab(FEED_URL, { fixture: FEED });

        await world.advance(SYNC_TIMEOUT - 1);
        expect(tab.get('settingsLoaded')).toBe(false);

        await world.advance(1);
        expect(tab.get('settingsLoaded')).toBe(true);
        expect(tab.get('settings')['settings.hide.watched.default']).toBe(true);
        expect(tab.$$('[id^="osasoft-better-subscriptions_"]').length).toBeGreaterThan(0);
    });
});

// what the scenarios above rely on
describe('the history helpers', () => {
    test('syncOf and syncHistory are each other\'s inverse', () => {
        const history = localHistory(25);
        expect(syncHistory(syncOf(history))).toEqual(history);
        expect(Object.keys(syncOf(history))).toEqual(['vw_meta', 'vw_0', 'vw_1', 'vw_2']);
        expect(history['w' + vid(0)] % SECOND).toBe(0);
    });
});
