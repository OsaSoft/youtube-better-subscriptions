/**
 * Regression tests for audit findings that were fixed before the page harness existed:
 * #326 (the settings page's destructive actions) and #327 (unwatch against YouTube's progress bar).
 *
 * They pass on master. To see that they would have caught the bugs, run them on the shipped files
 * of the commit before each fix:
 *
 *   git worktree add --detach /tmp/before-326 f05d454
 *   YBS_SOURCE_ROOT=/tmp/before-326 npx jest tests/harness/audit/regressions -t '#326'
 *   git worktree add --detach /tmp/before-327 63d0600
 *   YBS_SOURCE_ROOT=/tmp/before-327 npx jest tests/harness/audit/regressions -t '#327'
 */

const { createWorld } = require('..');
const {
    HOUR, T0, FEED_URL, PREFIX, vid, localHistory, syncOf, historyOf, syncOperations, junkKeys, memoryHistory,
    card, eye, crossedEye, isHidden, isFaded,
} = require('./helpers');

const FEED = 'subscription-feed-2026.html';
// a mark has been through the writer by then
const SYNCED = 5000;
const SCAN = 3000;

// Every test starts by checking that the pages it needs loaded: on another checkout
// (YBS_SOURCE_ROOT) a page that doesn't load must not pass for a behaviour that failed
function expectFeedTabRunning(tab) {
    expect(tab.get('settingsLoaded')).toBe(true);
    expect(tab.get('watchedVideosLoaded')).toBe(true);
    expect(tab.$$('[id^="' + PREFIX + '"]').length).toBeGreaterThan(0);
}

function expectSettingsPageShown(settings) {
    expect(settings.get('settingsLoaded')).toBe(true);
    expect(settings.$('.settings-list').classList.contains('hidden')).toBe(false);
}

// The context that carries out the settings page's actions: the background's writer, or on a checkout
// from before it the page itself
const actor = world => (world.contexts.find(context => context.name === 'background').scripts.includes('pages/historyWriter.js') ? 'background' : 'settings');

describe('#326 "Clear both" while a YouTube tab is open', () => {
    // The tab hears of the clear as one change event per key of sync storage, and reads storage
    // between them. Both orders of the writer's answer and the events.
    test.each(['events-first', 'answer-first'])('nothing of the cleared history comes back (%s)', async (order) => {
        const local = localHistory(30);
        const world = createWorld({ local, sync: syncOf(local), eventsPerKey: true, order, background: true });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.advance(SYNCED);
        expectFeedTabRunning(tab);
        expect(memoryHistory(tab)).toEqual(local);
        const settings = await world.openSettings();
        await world.settle();
        expectSettingsPageShown(settings);

        settings.click(settings.document.getElementById('watched.clear'));
        expect(settings.$('#confirm-modal').classList.contains('hidden')).toBe(false);
        settings.fill('input[name="clear-scope"][value="both"]', true);
        settings.click('#modal-confirm');
        await world.settle();
        // whatever the tab does by itself afterwards: reloads, writes
        await world.advance(2 * SYNCED);

        expect(world.storage.ops({ context: actor(world), area: 'sync', method: 'remove' }).length).toBeGreaterThan(0);
        expect({
            local: historyOf(world.storage.local),
            sync: syncOperations(world.storage.sync),
            tabMemory: memoryHistory(tab),
            junk: junkKeys(world.storage.local),
        }).toEqual({ local: {}, sync: [], tabMemory: {}, junk: [] });

        // and the tab's next write doesn't bring it back
        tab.click(eye(card(tab, 'testVid_001')));
        await world.advance(2 * SYNCED);
        expect(Object.keys(historyOf(world.storage.local))).toEqual(['wtestVid_001']);
        expect(syncOperations(world.storage.sync)).toEqual(['wtestVid_001']);
    });
});

describe('#326 Force Pull when sync storage can\'t be read', () => {
    test('says so and leaves this device\'s history as it was', async () => {
        const local = localHistory(8);
        const other = localHistory(3, { start: 100 });
        const world = createWorld({ local, sync: syncOf(other) });
        const settings = await world.openSettings();
        world.startBackground();
        await world.settle();
        expectSettingsPageShown(settings);
        const before = world.storage.ops().length;

        world.storage.fail({ context: actor(world), area: 'sync', method: 'get', key: null }, 'Sync is unavailable');
        settings.click('#force-pull');
        await world.settle();

        const since = world.storage.ops().slice(before);
        // the read that failed is Force Pull's
        expect(since.filter(op => op.error).map(op => [op.context, op.area, op.method, op.error]))
            .toEqual([[actor(world), 'sync', 'get', 'Sync is unavailable']]);
        expect(historyOf(world.storage.local)).toEqual(local);
        expect(since.filter(op => op.area === 'local' && op.method !== 'get')).toEqual([]);
        const result = settings.$('#sync-result');
        expect(result.className).toContain('sync-result--error');
        expect(result.textContent).toContain('Sync is unavailable');
    });
});

describe('#327 an explicit "unwatched" against YouTube\'s progress bar', () => {
    // the fixture's second video has YouTube's progress bar
    const VIDEO = 'testVid_002';
    const settings = {
        'settings.mark.watched.youtube.watched': true,
        'settings.hide.watched.default': false,
    };
    const stored = { local: { settings_cache: settings }, sync: { settings } };

    test('unwatching sticks through the following scans', async () => {
        const world = createWorld({ ...stored, background: true });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.advance(SYNCED);
        expectFeedTabRunning(tab);
        // first contact: YouTube shows it as watched, so it is stored as watched
        expect(Object.keys(historyOf(world.storage.local))).toContain('w' + VIDEO);
        expect(crossedEye(card(tab, VIDEO))).not.toBeNull();

        tab.click(crossedEye(card(tab, VIDEO)));
        await world.advance(3 * SCAN);

        const history = historyOf(world.storage.local);
        expect(history).toHaveProperty('n' + VIDEO);
        expect(history).not.toHaveProperty('w' + VIDEO);
        const item = card(tab, VIDEO);
        expect({ hidden: isHidden(item), faded: isFaded(item), eye: eye(item) !== null, crossedEye: crossedEye(item) !== null })
            .toEqual({ hidden: false, faded: false, eye: true, crossedEye: false });
    });

    test('a card rendered later stays unwatched too, before the next scan', async () => {
        // the feed without the card, and the card as YouTube renders it, from a page the extension
        // doesn't run on
        const pristine = await createWorld().openTab('https://example.org/', { fixture: FEED });
        const markup = card(pristine, VIDEO).outerHTML;
        card(pristine, VIDEO).remove();
        const feedWithoutCard = pristine.document.body.innerHTML;
        const neighbour = 'testVid_001';

        const world = createWorld({ ...stored, local: { ...stored.local, ['n' + VIDEO]: T0 - HOUR }, background: true });
        const tab = await world.openTab(FEED_URL, { body: feedWithoutCard });
        await world.advance(SYNCED);
        expectFeedTabRunning(tab);
        // nothing has touched the stored "unwatched" while its card was not there
        expect(card(tab, VIDEO)).toBeNull();
        expect(historyOf(world.storage.local)['n' + VIDEO]).toBe(T0 - HOUR);
        expect(historyOf(world.storage.local)).not.toHaveProperty('w' + VIDEO);

        card(tab, neighbour).insertAdjacentHTML('afterend', markup);
        // the feed observer, not the 3 s scan
        await world.settle();

        const history = historyOf(world.storage.local);
        expect(history['n' + VIDEO]).toBe(T0 - HOUR);
        expect(history).not.toHaveProperty('w' + VIDEO);
        const item = card(tab, VIDEO);
        expect({ hidden: isHidden(item), faded: isFaded(item), eye: eye(item) !== null, crossedEye: crossedEye(item) !== null })
            .toEqual({ hidden: false, faded: false, eye: true, crossedEye: false });
    });
});

// kept out of the scenarios: the ids the helpers make are valid video ids
test('the helper ids are 11 characters', () => {
    expect(vid(7)).toHaveLength(11);
});
