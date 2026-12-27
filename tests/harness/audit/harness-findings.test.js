/**
 * Bugs found with the page harness itself (not in the December 2026 audit), and behaviours it was
 * used to check that turned out fine. See audit-findings.test.js for how knownBug() tests read.
 */

const { createWorld, knownBug, SYNC_LIMITS } = require('..');
const { localHistory, syncOperations } = require('./helpers');

describe('(a) the settings page loads common.js and settingsLoader.js before util.js', () => {
    // settingsLoader.js starts reading storage as it loads, and loadSettings() calls log() from
    // util.js, two <script> tags further down, as soon as the answer is in
    const stored = { local: { settings_cache: { 'settings.hide.shorts': true } }, sync: { settings: { 'settings.hide.shorts': true } } };

    async function scenario() {
        const world = createWorld(stored);
        // the answer to the first read arrives while the browser fetches the next script
        const settings = await world.openSettings({ yieldBetweenScripts: true });
        await world.settle();
        expect(settings.scripts).toContain('settingsLoader.js');
        expect(settings.scripts).toContain('util.js');
        expect(settings.scripts.indexOf('settingsLoader.js')).toBeLessThan(settings.scripts.indexOf('util.js'));
        // the crash this finding is about, and no other error: anything else fails the test
        const crashes = world.takeErrors(/ReferenceError: log is not defined/, { context: 'settings', kind: 'rejection' });
        if (crashes.length === 0) {
            // without the crash the settings must be there: anything less is another bug
            expect(settings.$('.settings-list').classList.contains('hidden')).toBe(false);
            expect(settings.$('.loading-spinner').classList.contains('hidden')).toBe(true);
            expect(settings.document.getElementById('settings.hide.shorts').checked).toBe(true);
        }
        return { world, settings, crashes };
    }

    knownBug('harness finding (a)', 'the settings show whenever the storage answer arrives', scenario, ({ crashes }) => {
        expect(crashes.map(entry => entry.kind + ': ' + entry.text)).toEqual([]);
    });

    test('they do show when every script has loaded before the answer', async () => {
        const world = createWorld(stored);
        const settings = await world.openSettings();
        await world.settle();

        expect(settings.$('.settings-list').classList.contains('hidden')).toBe(false);
        expect(settings.document.getElementById('settings.hide.shorts').checked).toBe(true);
    });

    test('the popup and the changelog page, which load util.js first, are not affected', async () => {
        const world = createWorld(stored);
        await world.openTab('https://www.youtube.com/feed/subscriptions', { fixture: 'subscription-feed-2026.html' });

        const popup = await world.openPopup({ yieldBetweenScripts: true });
        const changelog = await world.openPage('pages/changelog.html', { yieldBetweenScripts: true });
        await world.settle();

        expect(popup.get('settingsLoaded')).toBe(true);
        expect(popup.$('#popup-hidden-heading').textContent).not.toBe('');
        expect(changelog.scripts[0]).toBe('util.js');
    });
});

describe('checked and fine: the watch history under the real sync quota', () => {
    test('7,000 videos: Force Sync fills the quota without an error and leaves room for the other keys', async () => {
        const world = createWorld({ local: localHistory(7000) });
        const settings = await world.openSettings();
        world.startBackground();

        settings.click('#force-sync');
        await world.advance(2000);

        const writes = world.storage.ops({ area: 'sync', method: 'set' });
        expect(writes.map(op => op.error)).toEqual([null]);
        const synced = syncOperations(world.storage.sync);
        expect(synced.length).toBeGreaterThan(4000);
        expect(synced.length).toBeLessThan(7000);
        // the newest ones
        expect(synced).toContain('wv0000000000');
        expect(synced).not.toContain('wv0000006999');
        expect(settings.$('#sync-result').className).toContain('sync-result--warning');
        const count = number => number.toLocaleString('en');
        expect(settings.$('#sync-result').textContent).toContain('Synced ' + count(synced.length) + ' videos');
        expect(settings.$('#sync-result').textContent).toContain(count(7000 - synced.length) + ' videos not synced');

        // a full channel exception list still fits: the history left it room
        const list = Array.from({ length: 25 }, (unused, i) => '@' + String(i).padStart(30, 'c'));
        expect(settings.window.getChannelExceptionsBytes(list)).toBeLessThanOrEqual(settings.get('MAX_CHANNEL_EXCEPTIONS_BYTES'));
        let error = null;
        settings.api.storage.sync.set({ channel_exceptions: list }).catch(e => { error = e.message; });
        await world.settle();
        expect(error).toBeNull();
        expect(world.storage.bytesInUse('sync')).toBeLessThanOrEqual(SYNC_LIMITS.QUOTA_BYTES);
    });
});
