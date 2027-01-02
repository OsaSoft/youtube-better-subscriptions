/**
 * @jest-environment-options {"url": "https://www.youtube.com/"}
 *
 * One settings-change path: a change of the saved settings (storage.sync "settings") is applied the
 * same way wherever it comes from, the settings page never writes back values the user didn't see,
 * and nothing is stored automatically before the saved settings are known.
 *
 * Several contexts on one asynchronous storage (tests/helpers/shared-storage.js): settings pages
 * (each with a document of its own, scripts in settings.html's order), a YouTube tab (the content
 * scripts without pageHandler.js, on the test's document) and "another device" that only writes
 * storage. Test names start with the number of the acceptance criterion they check; "Fn" marks a test
 * for audit finding n, which fails on master (YBS_SOURCE_ROOT=<master checkout> npx jest <this file>).
 */

const fs = require('fs');
const path = require('path');
const sharedStorage = require('../helpers/shared-storage');
const { loadSharedContext, settle } = sharedStorage;

// every hook and fault a test sets up must have been used: one that never fires proves nothing
const storages = [];
function createSharedStorage(options) {
    const shared = sharedStorage.createSharedStorage(options);
    storages.push(shared);
    return shared;
}

const ROOT = path.join(__dirname, '../..');
const SETTINGS_HTML = fs.readFileSync(path.join(ROOT, 'pages/settings/settings.html'), 'utf8');
const FEED_HTML = fs.readFileSync(path.join(__dirname, '../fixtures/subscription-feed-2026-12-cow.html'), 'utf8');
// as in settings.html
const PAGE_FILES = ['util.js', 'historyCore.js', 'common.js', 'channelExceptions.js', 'settingsLoader.js', 'pages/settings/settings.js'];
// as in manifest.json, without pageHandler.js: the test starts the feed (initSubs) or the video page
const TAB_FILES = ['util.js', 'historyCore.js', 'common.js', 'channelExceptions.js', 'route.js', 'settingsLoader.js',
    'queries.js', 'subscriptionCache.js', 'videos/Video.js', 'videos/SubscriptionsVideo.js', 'subs-ui.js', 'layoutCheck.js',
    'subs.js', 'vid.js', 'popupStatus.js'];

const SHORTS = 'settings.hide.shorts';
const LIVES = 'settings.hide.lives';
const PREMIERES = 'settings.hide.premieres';
const PATTERNS = 'settings.hide.title.patterns';
const MOST_RELEVANT = 'settings.hide.most.relevant';
const AUTO_STORE = 'settings.hide.watched.auto.store';
const FUTURE = 'settings.from.a.newer.version';
const [ONE, TWO, THREE] = ['testCow_001', 'testCow_002', 'testCow_003'];
const VIDEO = 'abcdefghijk';
const OTHER_VIDEO = 'bcdefghijkl';

const tabs = [];

afterEach(() => {
    for (const tab of tabs.splice(0)) {
        tab.run('stopSubs()');
    }
    jest.useRealTimers();
    for (const shared of storages.splice(0)) {
        expect(shared.hooks).toHaveLength(0);
        expect(shared.faults).toHaveLength(0);
    }
    window.history.replaceState({}, '', '/');
});

async function until(condition, rounds = 20) {
    for (let i = 0; i < rounds && !condition(); i++) {
        await settle();
    }
    expect(condition()).toBe(true);
}

// A call that waits until the test lets it through: before it is applied (a read answered late), or
// with after: once applied but before its caller hears back
function holdCall(shared, match, { after = false } = {}) {
    let release;
    const released = new Promise(resolve => {
        release = resolve;
    });
    shared.hooks.push({ match, after, fn: () => released });
    return () => release();
}

const settingsRead = name => call => call.context === name && call.area === 'sync' && call.method === 'get' && call.arg === 'settings';
const syncSettingsWrite = name => call => call.context === name && call.area === 'sync' && call.method === 'set' && call.arg && 'settings' in call.arg;

// --- the settings page ---

function fakeLocalStorage() {
    const items = new Map();
    return {
        getItem: key => (items.has(key) ? items.get(key) : null),
        setItem: (key, value) => items.set(key, String(value)),
        removeItem: key => items.delete(key),
    };
}

function openSettingsPage(shared, name = 'settings') {
    const doc = document.implementation.createHTMLDocument('');
    doc.documentElement.innerHTML = SETTINGS_HTML.replace(/^<!DOCTYPE html>/i, '');
    const page = loadSharedContext(shared, name, PAGE_FILES);
    // a document of its own, and an extension page's location and localStorage (followUiLanguage)
    Object.assign(page.context, {
        document: doc, Event: window.Event,
        location: { protocol: 'chrome-extension:', reload: jest.fn() }, localStorage: fakeLocalStorage(),
        requestAnimationFrame: callback => setTimeout(callback, 0),
    });
    page.doc = doc;
    // what DOMContentLoaded starts
    page.run('setupButtons(); initSettings(); initTitlePatterns();');
    return page;
}

const field = (page, id) => page.doc.getElementById(id);
const formShown = page => !page.doc.querySelector('.settings-list').classList.contains('hidden');
function type(page, id, value) {
    field(page, id).value = value;
    field(page, id).dispatchEvent(new window.Event('input'));
}
function clickSave(page) {
    field(page, 'settings-save').click();
}
const toasts = page => [...page.doc.querySelectorAll('#toast-container .toast')]
    .map(toast => ({ text: toast.textContent, error: toast.classList.contains('toast--error') }));

async function openLoadedPage(shared, name) {
    const page = openSettingsPage(shared, name);
    await until(() => formShown(page));
    await settle();
    return page;
}

// another device (or a settings tab whose form isn't looked at): writes sync storage only
function openDevice(shared, name = 'device') {
    return loadSharedContext(shared, name, ['util.js', 'historyCore.js', 'common.js']);
}
async function saveElsewhere(device, settings) {
    await new Promise(resolve => device.browser.storage.sync.set({ settings }, resolve));
    await settle();
}

// --- a YouTube tab ---

function openTab(shared, { url = '/feed/subscriptions', html = FEED_HTML, name = 'tab' } = {}) {
    window.history.replaceState({}, '', url);
    document.body.innerHTML = '<div id="end"></div>' + html;
    const tab = loadSharedContext(shared, name, TAB_FILES);
    Object.assign(tab.context, {
        location: window.location, navigator, Event: window.Event, URLSearchParams: window.URLSearchParams,
        MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window),
        requestAnimationFrame: callback => setTimeout(callback, 0),
    });
    tab.context.loadMoreVideos = () => {};
    tabs.push(tab);
    return tab;
}

async function openFeed(shared, options) {
    const tab = openTab(shared, options);
    await until(() => tab.get('settingsLoaded'));
    await tab.context.initSubs();
    await settle();
    return tab;
}

const card = videoId => document.querySelector(`a[href*="${videoId}"]`).closest('ytd-rich-item-renderer');
const isHidden = item => item.style.display === 'none';
const banners = () => document.querySelectorAll('.osasoft-better-subscriptions_settings-updated-banner').length;
const hideWatchedToggles = () => document.querySelectorAll('#osasoft-better-subscriptions_hide-watched-toggle').length;
const mostRelevantShelf = () => document.querySelector('ytd-rich-grid-renderer > #contents > ytd-rich-section-renderer');

describe('settings page: the form shows the saved settings', () => {
    test('F1 #1 the form shows sync\'s settings once it answers, and Save does not put the cached ones back', async () => {
        const shared = createSharedStorage({
            local: { settings_cache: { [SHORTS]: true } },
            sync: { settings: { [SHORTS]: false, [LIVES]: true } },
        });
        const page = await openLoadedPage(shared);

        expect(field(page, SHORTS).checked).toBe(false);
        expect(field(page, LIVES).checked).toBe(true);
        // #12: the extension's own pages show no "synced" notice
        expect(page.doc.querySelector('.osasoft-better-subscriptions_settings-updated-banner')).toBeNull();

        clickSave(page);
        await settle();
        expect(shared.sync.settings[SHORTS]).toBe(false);
        expect(shared.sync.settings[LIVES]).toBe(true);
    });

    test('#1 sync answering after the 2 s first-install timeout still reaches the form', async () => {
        jest.useFakeTimers();
        const shared = createSharedStorage({ sync: { settings: { [LIVES]: true, [PATTERNS]: 'trailer\nteaser' } } });
        const release = holdCall(shared, settingsRead('settings'));
        const page = openSettingsPage(shared);

        await jest.advanceTimersByTimeAsync(2000);
        expect(formShown(page)).toBe(true);
        expect(field(page, LIVES).checked).toBe(false);

        release();
        await jest.advanceTimersByTimeAsync(10);
        expect(field(page, LIVES).checked).toBe(true);
        expect(field(page, PATTERNS).value).toBe('trailer\nteaser');
        // the pattern count describes the text shown
        expect(page.doc.getElementById('advanced-filters-status').textContent).toBe('2 title patterns');
        expect(shared.local.settings_cache).toEqual({ [LIVES]: true, [PATTERNS]: 'trailer\nteaser' });
    });

    test('F6 #16 no cache and a failing sync read: the page starts with the defaults', async () => {
        const shared = createSharedStorage();
        shared.faults.push({ match: settingsRead('settings'), message: 'sync is unavailable' });
        const page = openSettingsPage(shared);

        await until(() => formShown(page));
        expect(page.get('settingsLoaded')).toBe(true);
        expect(field(page, SHORTS).checked).toBe(false);
        expect(field(page, 'settings.hide.watched.label').checked).toBe(true);
    });

    test('F6 #16 a failing cache read carries on as if there were no cache', async () => {
        const shared = createSharedStorage({ sync: { settings: { [LIVES]: true } } });
        shared.faults.push({
            match: call => call.context === 'settings' && call.area === 'local' && call.method === 'get' && call.arg === 'settings_cache',
            message: 'local storage is unavailable',
        });
        const page = openSettingsPage(shared);

        await until(() => formShown(page));
        expect(field(page, LIVES).checked).toBe(true);
    });
});

describe.each(['events-first', 'callback-first'])('settings page Save (%s)', (order) => {
    test('F3 #3 a setting this version has no field for survives Save', async () => {
        const shared = createSharedStorage({ order, sync: { settings: { [FUTURE]: 'kept', [LIVES]: true } } });
        const page = await openLoadedPage(shared);

        field(page, SHORTS).checked = true;
        clickSave(page);
        await settle();

        expect(shared.sync.settings).toEqual({ [FUTURE]: 'kept', [LIVES]: true, [SHORTS]: true });
        expect(shared.local.settings_cache).toEqual(shared.sync.settings);
        expect(toasts(page)).toEqual([{ text: 'Settings saved successfully', error: false }]);
    });

    test('F2 #4 a failed sync write changes neither store, keeps the edits and says why', async () => {
        const stored = { [LIVES]: true };
        const shared = createSharedStorage({ order, local: { settings_cache: stored }, sync: { settings: stored } });
        const page = await openLoadedPage(shared);
        shared.faults.push({ match: syncSettingsWrite('settings'), message: 'QUOTA_BYTES_PER_ITEM quota exceeded' });

        field(page, SHORTS).checked = true;
        clickSave(page);
        await settle();

        expect(shared.sync.settings).toEqual(stored);
        expect(shared.local.settings_cache).toEqual(stored);
        expect(field(page, SHORTS).checked).toBe(true);
        expect(toasts(page)).toEqual([{ text: 'Settings were not saved: QUOTA_BYTES_PER_ITEM quota exceeded', error: true }]);

        // Save again once the browser takes it
        clickSave(page);
        await settle();
        expect(shared.sync.settings).toEqual({ [LIVES]: true, [SHORTS]: true });
        expect(shared.local.settings_cache).toEqual(shared.sync.settings);
    });

    test('#4 a failed read of the saved settings saves nothing', async () => {
        const shared = createSharedStorage({ order, sync: { settings: { [LIVES]: true } } });
        const page = await openLoadedPage(shared);
        const before = JSON.parse(JSON.stringify({ sync: shared.sync, local: shared.local }));
        shared.faults.push({ match: settingsRead('settings'), message: 'sync is unavailable' });

        field(page, SHORTS).checked = true;
        clickSave(page);
        await settle();

        expect({ sync: shared.sync, local: shared.local }).toEqual(before);
        expect(toasts(page)).toEqual([{ text: 'Settings were not saved: sync is unavailable', error: true }]);
        expect(field(page, SHORTS).checked).toBe(true);
    });

    test('#5 a failed cache write still counts as saved', async () => {
        const shared = createSharedStorage({ order, sync: { settings: { [LIVES]: true } } });
        const page = await openLoadedPage(shared);
        shared.faults.push({
            match: call => call.context === 'settings' && call.area === 'local' && call.method === 'set' && 'settings_cache' in call.arg,
            message: 'local storage is full',
        });

        field(page, SHORTS).checked = true;
        clickSave(page);
        await settle();

        expect(shared.sync.settings).toEqual({ [LIVES]: true, [SHORTS]: true });
        expect(toasts(page)).toEqual([{ text: 'Settings saved successfully', error: false }]);
    });

    test('#3 two settings tabs editing different fields both keep their edit; the same field: the last save wins', async () => {
        const shared = createSharedStorage({ order, sync: { settings: { [PATTERNS]: 'old' } } });
        const first = await openLoadedPage(shared, 'first');
        const second = await openLoadedPage(shared, 'second');

        field(first, SHORTS).checked = true;
        type(first, PATTERNS, 'first');
        field(second, LIVES).checked = true;
        type(second, PATTERNS, 'second');
        clickSave(first);
        await settle();
        clickSave(second);
        await settle();

        expect(shared.sync.settings).toEqual({ [PATTERNS]: 'second', [SHORTS]: true, [LIVES]: true });
        // and each form shows what is saved now
        expect(field(second, SHORTS).checked).toBe(true);
        expect(field(first, LIVES).checked).toBe(true);
        expect(field(first, PATTERNS).value).toBe('second');
    });

    test('#2 #3 an unsaved edit survives a change saved elsewhere, and Save keeps both', async () => {
        const shared = createSharedStorage({ order, sync: { settings: { [PATTERNS]: '' } } });
        const page = await openLoadedPage(shared);
        const device = openDevice(shared);

        field(page, LIVES).checked = true;
        type(page, 'settings.hide.duration.shorter.minutes', '25');
        await saveElsewhere(device, { [PATTERNS]: 'a\nb\nc', [SHORTS]: true, [LIVES]: false, 'settings.hide.duration.shorter.minutes': 5 });

        expect(field(page, SHORTS).checked).toBe(true);
        expect(field(page, PATTERNS).value).toBe('a\nb\nc');
        expect(page.doc.getElementById('advanced-filters-status').textContent).toBe('3 title patterns');
        // the edits
        expect(field(page, LIVES).checked).toBe(true);
        expect(field(page, 'settings.hide.duration.shorter.minutes').value).toBe('25');

        clickSave(page);
        await settle();
        expect(shared.sync.settings).toEqual({ [PATTERNS]: 'a\nb\nc', [SHORTS]: true, [LIVES]: true, 'settings.hide.duration.shorter.minutes': 25 });
    });

    test('#2 an edit typed right after pressing Save stays an unsaved edit', async () => {
        const shared = createSharedStorage({ order, sync: { settings: { [LIVES]: false } } });
        const page = await openLoadedPage(shared);

        field(page, SHORTS).checked = true;
        clickSave(page);
        // before the save is through
        field(page, LIVES).checked = true;
        await settle();

        expect(shared.sync.settings).toEqual({ [LIVES]: false, [SHORTS]: true });
        expect(field(page, LIVES).checked).toBe(true);
        clickSave(page);
        await settle();
        expect(shared.sync.settings).toEqual({ [LIVES]: true, [SHORTS]: true });
    });

    test('#2 a field changed back to its saved value is no longer an edit', async () => {
        const shared = createSharedStorage({ order, sync: { settings: { [SHORTS]: false } } });
        const page = await openLoadedPage(shared);
        const device = openDevice(shared);

        field(page, SHORTS).checked = true;
        field(page, SHORTS).checked = false;
        await saveElsewhere(device, { [SHORTS]: true });

        expect(field(page, SHORTS).checked).toBe(true);
    });
});

describe('settings page: changes while it loads', () => {
    test('#2 an edit made before sync answered stays; the other fields take sync\'s values', async () => {
        const shared = createSharedStorage({
            local: { settings_cache: { [SHORTS]: false } },
            sync: { settings: { [SHORTS]: false, [PREMIERES]: true } },
        });
        const release = holdCall(shared, settingsRead('settings'));
        const page = openSettingsPage(shared);
        await until(() => formShown(page));

        field(page, SHORTS).checked = true;
        release();
        await settle();

        expect(field(page, SHORTS).checked).toBe(true);
        expect(field(page, PREMIERES).checked).toBe(true);
        clickSave(page);
        await settle();
        expect(shared.sync.settings).toEqual({ [SHORTS]: true, [PREMIERES]: true });
    });

    test('#4 Save pressed before the form has loaded saves nothing', async () => {
        const shared = createSharedStorage({ sync: { settings: { [LIVES]: true } } });
        const release = holdCall(shared, call => call.context === 'settings' && call.area === 'local' && call.method === 'get');
        const page = openSettingsPage(shared);
        await settle();

        clickSave(page);
        await settle();
        expect(shared.sync.settings).toEqual({ [LIVES]: true });
        expect(shared.local.settings_cache).toBeUndefined();

        release();
        await until(() => formShown(page));
    });
});

describe('settings page: one save at a time', () => {
    test('Save runs under the Web Locks API lock the changelog page uses, where the page has it', async () => {
        const changelog = fs.readFileSync(path.join(ROOT, 'pages/changelog.js'), 'utf8');
        const lockName = changelog.match(/const CHANGELOG_SETTINGS_LOCK = "([^"]+)"/)[1];
        const shared = createSharedStorage({ sync: { settings: {} } });
        const page = await openLoadedPage(shared);
        const request = jest.fn((name, task) => task());
        page.context.navigator = { locks: { request } };

        field(page, SHORTS).checked = true;
        clickSave(page);
        await settle();

        expect(request).toHaveBeenCalledWith(lockName, expect.any(Function));
        expect(shared.sync.settings).toEqual({ [SHORTS]: true });
    });
});

describe('settings page: the language', () => {
    test('#6 a language saved elsewhere reloads the page only once it has no unsaved edits', async () => {
        const shared = createSharedStorage({ sync: { settings: {} } });
        const page = await openLoadedPage(shared);
        const device = openDevice(shared);

        field(page, SHORTS).checked = true;
        await saveElsewhere(device, { 'settings.ui.language': 'de' });
        expect(page.context.location.reload).not.toHaveBeenCalled();
        expect(field(page, 'settings.ui.language').value).toBe('de');

        // without the edit
        field(page, SHORTS).checked = false;
        await saveElsewhere(device, { 'settings.ui.language': 'de', [LIVES]: true });
        expect(page.context.location.reload).toHaveBeenCalledTimes(1);
        expect(page.context.localStorage.getItem('ui.language')).toBe('de');
    });

    test('#6 the page\'s own save of a language reloads it after the notice, unless an edit was typed since', async () => {
        jest.useFakeTimers();
        const shared = createSharedStorage({ sync: { settings: {} } });
        const page = openSettingsPage(shared);
        await jest.advanceTimersByTimeAsync(10);

        field(page, 'settings.ui.language').value = 'cs';
        clickSave(page);
        await jest.advanceTimersByTimeAsync(10);
        field(page, SHORTS).checked = true;
        await jest.advanceTimersByTimeAsync(1000);
        expect(page.context.location.reload).not.toHaveBeenCalled();

        clickSave(page);
        await jest.advanceTimersByTimeAsync(1000);
        expect(page.context.location.reload).toHaveBeenCalledTimes(1);
    });
});

describe('settings loader', () => {
    test('#10 a change saved while the load-time read is pending is not overwritten by that read', async () => {
        const shared = createSharedStorage({
            local: { settings_cache: { [SHORTS]: true } },
            sync: { settings: { [SHORTS]: true } },
        });
        const device = openDevice(shared);
        // the read is answered with what sync held before the change
        shared.hooks.push({
            match: settingsRead('tab'), after: true,
            fn: async () => {
                await saveElsewhere(device, { [SHORTS]: false, [LIVES]: true });
            },
        });
        const tab = openTab(shared, { url: '/watch?v=' + VIDEO });
        await until(() => tab.get('settingsLoaded'));
        await settle();

        expect(tab.get('settings')[SHORTS]).toBe(false);
        expect(tab.get('settings')[LIVES]).toBe(true);
        expect(shared.local.settings_cache).toEqual({ [SHORTS]: false, [LIVES]: true });
    });

    test('#11 the echo of a save, a save without changes and an unknown-key change notify nobody', async () => {
        const stored = { [SHORTS]: true };
        const shared = createSharedStorage({ local: { settings_cache: stored }, sync: { settings: stored } });
        const tab = await openFeed(shared);
        const notified = jest.fn();
        tab.get('settingsChangedCallbacks').push(notified);
        const page = await openLoadedPage(shared);
        const device = openDevice(shared);

        clickSave(page);
        await settle();
        await saveElsewhere(device, { [SHORTS]: true, [FUTURE]: 1 });
        await saveElsewhere(device, { [SHORTS]: true, [FUTURE]: 1 });

        expect(notified).not.toHaveBeenCalled();
        expect(banners()).toBe(0);
        // the newer version's key is kept in the cache
        expect(shared.local.settings_cache).toEqual({ [SHORTS]: true, [FUTURE]: 1 });
        expect(tab.get('settings')[FUTURE]).toBe(1);
    });

    test('#11 legacy log settings are migrated in memory and in the cache; sync is left to the next Save', async () => {
        const legacy = { 'settings.log.enabled': true, 'settings.log.debug': false, [FUTURE]: 'x' };
        const shared = createSharedStorage({
            local: { settings_cache: { 'settings.log.level': 3, [FUTURE]: 'x' } },
            sync: { settings: legacy },
        });
        const tab = openTab(shared, { url: '/watch?v=' + VIDEO });
        const notified = jest.fn();
        tab.get('settingsChangedCallbacks').push(notified);
        await until(() => tab.get('settingsLoaded'));
        await settle();

        // no write from a tab: its snapshot could be older than a save made meanwhile
        expect(shared.sync.settings).toEqual(legacy);
        expect(tab.get('settings')['settings.log.level']).toBe(3);
        expect(notified).not.toHaveBeenCalled();

        const page = await openLoadedPage(shared);
        field(page, SHORTS).checked = true;
        clickSave(page);
        await settle();
        expect(shared.sync.settings).toEqual({ 'settings.log.level': 3, [FUTURE]: 'x', [SHORTS]: true });
    });

    test('#1 #16 a late first-install answer after the timeout is applied as a change', async () => {
        jest.useFakeTimers();
        const shared = createSharedStorage({ sync: { settings: { [SHORTS]: true } } });
        const release = holdCall(shared, settingsRead('tab'));
        const tab = openTab(shared, { url: '/watch?v=' + VIDEO });
        const notified = jest.fn();
        tab.get('settingsChangedCallbacks').push(notified);

        await jest.advanceTimersByTimeAsync(2000);
        expect(tab.get('settingsLoaded')).toBe(true);
        expect(tab.get('settings')[SHORTS]).toBe(false);

        release();
        await jest.advanceTimersByTimeAsync(10);
        expect(tab.get('settings')[SHORTS]).toBe(true);
        expect(notified).toHaveBeenCalledTimes(1);
        expect(notified.mock.calls[0][2]).toEqual({ initial: true, changedKeys: [SHORTS] });
        expect(shared.local.settings_cache).toEqual({ [SHORTS]: true });
    });

    test('F6 #16 no cache and a failing sync read: a tab starts with the defaults', async () => {
        const shared = createSharedStorage();
        shared.faults.push({ match: settingsRead('tab'), message: 'sync is unavailable' });
        const tab = openTab(shared, { url: '/watch?v=' + VIDEO });

        await until(() => tab.get('settingsLoaded'));
        expect(tab.get('settings')).toEqual(tab.get('DEFAULT_SETTINGS'));
    });
});

describe('an open feed follows a settings change', () => {
    async function feedWith(settings, { local = {}, url } = {}) {
        const shared = createSharedStorage({
            local: { settings_cache: settings, ...local },
            sync: { settings },
        });
        const tab = await openFeed(shared, { url });
        return { shared, tab, device: openDevice(shared) };
    }

    test('F4 #7a #12 a filter turned on elsewhere hides the matching videos at once, with one notice', async () => {
        const { tab, device } = await feedWith({});
        expect(isHidden(card(TWO))).toBe(false);

        await saveElsewhere(device, { [PATTERNS]: 'video two', [SHORTS]: true });

        expect(isHidden(card(TWO))).toBe(true);
        expect(isHidden(card(ONE))).toBe(false);
        expect(tab.get('hideShorts')).toBe(true);
        expect(banners()).toBe(1);
    });

    test('#7b #9 a filter turned off shows its videos again; watched ones stay hidden; Hide watched is not flipped', async () => {
        const { tab, device } = await feedWith({ [PATTERNS]: 'video two', [LIVES]: true }, { local: { ['w' + ONE]: Date.now() } });
        expect(isHidden(card(TWO))).toBe(true);
        expect(isHidden(card(ONE))).toBe(true);

        await saveElsewhere(device, { [PATTERNS]: '', 'settings.hide.watched.default': false });

        expect(isHidden(card(TWO))).toBe(false);
        expect(isHidden(card(ONE))).toBe(true);
        expect(tab.get('hideWatched')).toBe(true);
        expect(tab.get('hideLives')).toBe(false);
        expect(hideWatchedToggles()).toBe(1);
    });

    test('#9 the user\'s Hide watched switch stays as it is', async () => {
        const { tab, device } = await feedWith({}, { local: { ['w' + ONE]: Date.now() } });
        document.getElementById('osasoft-better-subscriptions_hide-watched-toggle').click();
        expect(tab.get('hideWatched')).toBe(false);

        await saveElsewhere(device, { 'settings.hide.watched.default': true, [SHORTS]: true });

        expect(tab.get('hideWatched')).toBe(false);
        expect(isHidden(card(ONE))).toBe(false);
    });

    test('#7a #7b the "Most relevant" shelf is hidden and shown again', async () => {
        const { device } = await feedWith({ [MOST_RELEVANT]: true });
        expect(mostRelevantShelf().style.display).toBe('none');

        await saveElsewhere(device, { [MOST_RELEVANT]: false });
        expect(mostRelevantShelf().style.display).toBe('');

        await saveElsewhere(device, { [MOST_RELEVANT]: true });
        expect(mostRelevantShelf().style.display).toBe('none');
    });

    test('#7c #7d header controls and buttons are rebuilt once, with their settings', async () => {
        const { device } = await feedWith({});
        const markAll = () => document.querySelectorAll('#osasoft-better-subscriptions_subs-grid-menu-mark-all').length;
        expect(markAll()).toBe(1);

        await saveElsewhere(device, { 'settings.hide.watched.all.label': false, 'settings.hide.watched.label': false });

        expect(markAll()).toBe(0);
        expect(document.getElementById('osasoft-better-subscriptions_hide-watched-toggle-label')).toBeNull();
        expect(hideWatchedToggles()).toBe(1);
        // at most one button per card
        for (const item of document.querySelectorAll('ytd-rich-item-renderer')) {
            expect(item.querySelectorAll('#osasoft-better-subscriptions_mark-watched, #osasoft-better-subscriptions_mark-unwatched').length).toBeLessThanOrEqual(1);
        }
    });

    test('#7d per-video buttons follow their settings, one per card, also switched back and forth', async () => {
        const { device } = await feedWith({});
        const buttons = item => item.querySelectorAll('#osasoft-better-subscriptions_mark-watched, #osasoft-better-subscriptions_mark-unwatched').length;
        const wrappers = item => item.querySelectorAll('.subs-btn-compact-wrapper').length;
        const cards = () => [...document.querySelectorAll('ytd-rich-item-renderer')].filter(item => item.querySelector('a[href*="/watch?v="]'));
        const compact = () => document.querySelectorAll('.subs-btn-container--compact').length;
        expect(cards().length).toBeGreaterThan(2);
        expect(compact()).toBeGreaterThan(0);

        for (let round = 0; round < 2; round++) {
            await saveElsewhere(device, { 'settings.hide.mark.watched.button': true });
            expect(cards().map(buttons)).toEqual(cards().map(() => 0));

            await saveElsewhere(device, { 'settings.mark.watched.button.compact': false });
            expect(cards().map(buttons)).toEqual(cards().map(() => 1));
            expect(compact()).toBe(0);
            expect(document.querySelectorAll('.subs-btn-container--bottom').length).toBe(cards().length);

            await saveElsewhere(device, {});
            expect(cards().map(buttons)).toEqual(cards().map(() => 1));
            expect(compact()).toBe(cards().length);
            expect(cards().map(wrappers).every(count => count <= 1)).toBe(true);
        }
    });

    test('#7e a language changed on a page that is not a feed: the WATCHED badge is drawn again later', async () => {
        const shared = createSharedStorage({ sync: { settings: {} }, local: { settings_cache: {} } });
        const tab = openTab(shared, { url: '/watch?v=' + VIDEO, html: '' });
        await until(() => tab.get('settingsLoaded'));
        const style = document.createElement('style');
        style.id = 'osasoft-better-subscriptions_watched-badge-style';
        document.head.appendChild(style);

        await saveElsewhere(openDevice(shared), { 'settings.ui.language': 'de' });
        expect(document.getElementById('osasoft-better-subscriptions_watched-badge-style')).toBeNull();
    });

    test('#7f the scan interval follows the refresh rate; other changes keep the one interval', async () => {
        const { tab, device } = await feedWith({});
        const first = tab.get('intervalId');

        await saveElsewhere(device, { [SHORTS]: true });
        expect(tab.get('intervalId')).toBe(first);

        const clear = jest.spyOn(window, 'clearInterval');
        await saveElsewhere(device, { [SHORTS]: true, 'settings.hide.watched.refresh.rate': 500 });
        expect(clear).toHaveBeenCalledWith(first);
        expect(tab.get('intervalId')).not.toBe(first);
        clear.mockRestore();
    });

    test('#7f turning the layout warning off removes it', async () => {
        const { tab, device } = await feedWith({});
        tab.run('showLayoutWarning({youtubeVideos: 10, cards: 0, videoIds: 0})');
        expect(document.getElementById('osasoft-better-subscriptions_layout-warning')).not.toBeNull();

        await saveElsewhere(device, { 'settings.warn.layout.break': false });
        expect(document.getElementById('osasoft-better-subscriptions_layout-warning')).toBeNull();
    });

    test('#7e #12 a new language: the controls, the notice and later text in it; back to the browser\'s language', async () => {
        const readCatalog = language => JSON.parse(fs.readFileSync(path.join(ROOT, '_locales', language, 'messages.json'), 'utf8'));
        const { tab, device } = await feedWith({});
        tab.browser.runtime.sendMessage = message => Promise.resolve(message.action === 'getUiCatalogs'
            ? [readCatalog(message.language), readCatalog('en')] : undefined);
        const label = () => document.getElementById('osasoft-better-subscriptions_hide-watched-toggle-label').textContent;
        const banner = () => [...document.querySelectorAll('.osasoft-better-subscriptions_settings-updated-banner')].pop().textContent;
        expect(label()).toBe('Hide watched');

        await saveElsewhere(device, { 'settings.ui.language': 'de' });
        expect(label()).toBe('Gesehene ausblenden');
        expect(banner()).toBe('Better Subscriptions: Einstellungen synchronisiert und übernommen.');

        await saveElsewhere(device, { 'settings.ui.language': '' });
        expect(label()).toBe('Hide watched');
        expect(banner()).toBe('Better Subscriptions: Settings synced and applied.');
    });

    test('#7c the stop-loading button follows its style, and "off" releases a stopped feed', async () => {
        const { device } = await feedWith({}, { local: { subs_stop_loading_older: true } });
        const stopped = () => document.documentElement.hasAttribute('osasoft-better-subscriptions_stop-loading');
        const button = () => document.getElementById('osasoft-better-subscriptions_stop-loading-older');
        expect(stopped()).toBe(true);
        expect(button().getAttribute('data-style')).toBe('icon-text');

        await saveElsewhere(device, { 'settings.stop.loading.button.style': 'icon' });
        expect(button().getAttribute('data-style')).toBe('icon');
        expect(stopped()).toBe(true);

        await saveElsewhere(device, { 'settings.stop.loading.button.style': 'off' });
        expect(button()).toBeNull();
        expect(stopped()).toBe(false);
    });

    test('#12 a feed in a background tab applies the change without a notice', async () => {
        const { device } = await feedWith({});
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        try {
            await saveElsewhere(device, { [PATTERNS]: 'video two' });
        } finally {
            delete document.visibilityState;
        }
        expect(isHidden(card(TWO))).toBe(true);
        expect(banners()).toBe(0);
    });

    test('#12 a YouTube page that is not a feed shows no notice', async () => {
        const shared = createSharedStorage({ sync: { settings: {} }, local: { settings_cache: {} } });
        const tab = openTab(shared, { url: '/watch?v=' + VIDEO, html: '' });
        await until(() => tab.get('settingsLoaded'));
        await saveElsewhere(openDevice(shared), { [PATTERNS]: 'video two', [SHORTS]: true });

        expect(tab.get('settings')[SHORTS]).toBe(true);
        expect(banners()).toBe(0);
        expect(hideWatchedToggles()).toBe(0);
    });

    test('#11 a change only to settings without an effect on the page changes nothing on it', async () => {
        const { device } = await feedWith({ [PATTERNS]: 'video two' });
        const toggle = document.getElementById('osasoft-better-subscriptions_hide-watched-toggle');

        await saveElsewhere(device, { [PATTERNS]: 'video two', 'settings.changelog.auto.open': false, 'settings.log.level': 2, [FUTURE]: true });

        expect(banners()).toBe(0);
        expect(isHidden(card(TWO))).toBe(true);
        // not rebuilt
        expect(document.getElementById('osasoft-better-subscriptions_hide-watched-toggle')).toBe(toggle);
    });

    test('#13 a change while navigating away touches nothing; a cancelled navigation rebuilds with it', async () => {
        const { tab, device } = await feedWith({});
        tab.run('removeControlsOnNavigateStart()');

        await saveElsewhere(device, { [PATTERNS]: 'video two', [SHORTS]: true });
        expect(isHidden(card(TWO))).toBe(false);
        expect(hideWatchedToggles()).toBe(0);
        expect(banners()).toBe(0);
        // the flags are the new settings' (the next page starts with them)
        expect(tab.get('hideShorts')).toBe(true);

        tab.run('restoreControlsAfterAbortedNavigation()');
        expect(isHidden(card(TWO))).toBe(true);
        expect(hideWatchedToggles()).toBe(1);
    });

    test('#8 a page type turned off stops the feed there; turned on starts it once', async () => {
        const { tab, device } = await feedWith({}, { url: '/', local: { ['w' + ONE]: Date.now() } });
        expect(isHidden(card(ONE))).toBe(true);
        expect(tab.run('getPopupStatus().pageKind')).toBe('feed');

        await saveElsewhere(device, { 'settings.hide.watched.support.home': false });
        expect(isHidden(card(ONE))).toBe(false);
        expect(hideWatchedToggles()).toBe(0);
        expect(tab.get('feedObserver')).toBeNull();
        expect(tab.run('getPopupStatus().pageKind')).toBe('inactive');

        const setInterval = jest.spyOn(window, 'setInterval');
        await saveElsewhere(device, { 'settings.hide.watched.support.home': true });
        await until(() => tab.get('feedObserver') != null);
        await settle();
        expect(isHidden(card(ONE))).toBe(true);
        expect(hideWatchedToggles()).toBe(1);
        expect(setInterval).toHaveBeenCalledTimes(1);
        // one notice for each of the two changes
        expect(banners()).toBe(2);
        expect(tab.run('getPopupStatus().pageKind')).toBe('feed');
        setInterval.mockRestore();
    });

    test('#8 a page type change for another page type leaves the feed alone', async () => {
        const { device } = await feedWith({});
        const toggle = document.getElementById('osasoft-better-subscriptions_hide-watched-toggle');

        await saveElsewhere(device, { 'settings.hide.watched.support.home': false });
        expect(document.getElementById('osasoft-better-subscriptions_hide-watched-toggle')).toBe(toggle);
        expect(banners()).toBe(0);
    });

    test('#10 #9 sync answering after the feed started from the cache: the saved settings, and the saved default of Hide watched', async () => {
        jest.useFakeTimers();
        const shared = createSharedStorage({
            local: { settings_cache: { 'settings.hide.watched.default': false }, ['w' + ONE]: Date.now() },
            sync: { settings: { 'settings.hide.watched.default': true, [PATTERNS]: 'video two' } },
        });
        const release = holdCall(shared, settingsRead('tab'));
        const tab = openTab(shared);
        await jest.advanceTimersByTimeAsync(2000);
        const init = tab.context.initSubs();
        await jest.advanceTimersByTimeAsync(10);
        await init;
        expect(isHidden(card(ONE))).toBe(false);

        release();
        await jest.advanceTimersByTimeAsync(10);
        expect(tab.get('hideWatched')).toBe(true);
        expect(isHidden(card(ONE))).toBe(true);
        expect(isHidden(card(TWO))).toBe(true);
    });
});

describe('automatic history writes wait for the saved settings', () => {
    function tabWith({ cached, saved, url = '/watch?v=' + VIDEO }) {
        const shared = createSharedStorage({
            local: { settings_cache: { [AUTO_STORE]: cached } },
            sync: { settings: { [AUTO_STORE]: saved } },
        });
        const release = holdCall(shared, settingsRead('tab'));
        const tab = openTab(shared, { url, html: '' });
        return { shared, tab, release };
    }
    const storedAsWatched = (shared, tab, videoId) => Boolean(shared.local['w' + videoId] || tab.get('watchedVideos')['w' + videoId]);

    test('F5 #15 nothing is stored before sync answers; stored after an "on" answer', async () => {
        const { shared, tab, release } = tabWith({ cached: true, saved: true });
        await until(() => tab.get('settingsLoaded'));

        tab.context.onVideoPage();
        await settle();
        expect(storedAsWatched(shared, tab, VIDEO)).toBe(false);

        release();
        await until(() => storedAsWatched(shared, tab, VIDEO));
    });

    test('F5 #15 a stale cached "on" stores nothing once sync answers "off"', async () => {
        const { shared, tab, release } = tabWith({ cached: true, saved: false });
        await until(() => tab.get('settingsLoaded'));

        tab.context.onVideoPage();
        await settle();
        release();
        await settle();
        expect(storedAsWatched(shared, tab, VIDEO)).toBe(false);
    });

    test('#15 a stale cached "off" stores the video once sync answers "on" (Shorts too)', async () => {
        const { shared, tab, release } = tabWith({ cached: false, saved: true, url: '/shorts/' + VIDEO });
        await until(() => tab.get('settingsLoaded'));

        tab.context.onShortPage();
        release();
        await until(() => storedAsWatched(shared, tab, VIDEO));
    });

    test('#15 nothing is stored for a video the user left before sync answered', async () => {
        const { shared, tab, release } = tabWith({ cached: true, saved: true });
        await until(() => tab.get('settingsLoaded'));

        tab.context.onVideoPage();
        window.history.replaceState({}, '', '/watch?v=' + OTHER_VIDEO);
        release();
        await settle();
        expect(storedAsWatched(shared, tab, VIDEO)).toBe(false);
        expect(storedAsWatched(shared, tab, OTHER_VIDEO)).toBe(false);
    });

    test('#15 without an answer in 2 s the cached value decides', async () => {
        jest.useFakeTimers();
        const { shared, tab } = tabWith({ cached: true, saved: false });
        await jest.advanceTimersByTimeAsync(10);
        expect(tab.get('settingsLoaded')).toBe(true);

        tab.context.onVideoPage();
        await jest.advanceTimersByTimeAsync(1000);
        expect(storedAsWatched(shared, tab, VIDEO)).toBe(false);
        await jest.advanceTimersByTimeAsync(1000);
        expect(storedAsWatched(shared, tab, VIDEO)).toBe(true);
    });

    test('F5 #15 the feed stores nothing YouTube shows as watched before sync answers "off"', async () => {
        const PROGRESS_BAR = '<yt-thumbnail-overlay-progress-bar-view-model><div class="ytThumbnailOverlayProgressBarHost' +
            'WatchedProgressBarSegment"></div></yt-thumbnail-overlay-progress-bar-view-model>';
        const html = FEED_HTML.replace(new RegExp(`(<a href="/watch\\?v=${THREE}"[^>]*>.*?)(</yt-thumbnail-view-model>)`), `$1${PROGRESS_BAR}$2`);
        const shared = createSharedStorage({
            local: { settings_cache: { 'settings.mark.watched.youtube.watched': true } },
            sync: { settings: { 'settings.mark.watched.youtube.watched': false } },
        });
        const release = holdCall(shared, settingsRead('tab'));
        const tab = openTab(shared, { html });
        await until(() => tab.get('settingsLoaded'));

        const init = tab.context.initSubs();
        await settle();
        expect(storedAsWatched(shared, tab, THREE)).toBe(false);
        release();
        await init;
        await settle();
        expect(storedAsWatched(shared, tab, THREE)).toBe(false);
        expect(isHidden(card(THREE))).toBe(false);
    });
});

// Races and gaps the independent review found
describe('review findings', () => {
    const storedAsWatched = (shared, tab, videoId) => Boolean(shared.local['w' + videoId] || tab.get('watchedVideos')['w' + videoId]);

    test('#15 settings removed from sync while the cache is read: the cached opt-out still decides', async () => {
        const shared = createSharedStorage({
            local: { settings_cache: { [AUTO_STORE]: false } },
            sync: { settings: { [AUTO_STORE]: false } },
        });
        const release = holdCall(shared, call => call.context === 'tab' && call.area === 'local' && call.method === 'get');
        const tab = openTab(shared, { url: '/watch?v=' + VIDEO, html: '' });
        const device = openDevice(shared);
        await new Promise(resolve => device.browser.storage.sync.remove('settings', resolve));
        await settle();
        release();
        await until(() => tab.get('settingsLoaded'));
        await settle();

        expect(tab.get('settings')[AUTO_STORE]).toBe(false);
        tab.context.onVideoPage();
        await settle();
        expect(storedAsWatched(shared, tab, VIDEO)).toBe(false);
    });

    test.each(['events-first', 'callback-first'])('#1 #3 Save before sync answered shows what is saved, and a second Save keeps it (%s)', async (order) => {
        const shared = createSharedStorage({ order, local: { settings_cache: { [LIVES]: false } }, sync: { settings: { [LIVES]: true } } });
        const release = holdCall(shared, settingsRead('settings'));
        const page = openSettingsPage(shared);
        await until(() => formShown(page));
        expect(field(page, LIVES).checked).toBe(false);

        clickSave(page);
        await settle();
        expect(field(page, LIVES).checked).toBe(true);

        release();
        await settle();
        expect(page.run('hasUnsavedEdits()')).toBe(false);
        clickSave(page);
        await settle();
        expect(shared.sync.settings).toEqual({ [LIVES]: true });
    });

    test.each(['events-first', 'callback-first'])('#2 an edit made right after pressing Save stays, also one back to the old value (%s)', async (order) => {
        const shared = createSharedStorage({ order, sync: { settings: { [LIVES]: false } } });
        const page = await openLoadedPage(shared);
        // switched back once the write is in, before its change event and its answer reach the page
        shared.hooks.push({ match: syncSettingsWrite('settings'), after: true, fn: () => { field(page, LIVES).checked = false; } });

        field(page, LIVES).checked = true;
        clickSave(page);
        await settle();
        expect(shared.sync.settings).toEqual({ [LIVES]: true });

        expect(field(page, LIVES).checked).toBe(false);
        expect(page.run('unsavedEdits()')).toEqual({ [LIVES]: false });
        clickSave(page);
        await settle();
        expect(shared.sync.settings).toEqual({ [LIVES]: false });
    });

    test.each(['events-first', 'callback-first'])('#2 #5 a change from elsewhere that lands while Save finishes is what the form and the cache end with (%s)', async (order) => {
        const shared = createSharedStorage({ order, sync: { settings: {} } });
        const page = await openLoadedPage(shared);
        const device = openDevice(shared);
        const release = holdCall(shared, syncSettingsWrite('settings'), { after: true });

        field(page, SHORTS).checked = true;
        clickSave(page);
        await settle();
        await saveElsewhere(device, { [SHORTS]: true, [PREMIERES]: true });
        release();
        await settle();

        expect(shared.sync.settings).toEqual({ [SHORTS]: true, [PREMIERES]: true });
        expect(shared.local.settings_cache).toEqual(shared.sync.settings);
        expect(field(page, PREMIERES).checked).toBe(true);
        expect(page.run('hasUnsavedEdits()')).toBe(false);
    });

    test('#3 settings only in the cache: Save keeps a key this version has no field for', async () => {
        const shared = createSharedStorage({ local: { settings_cache: { [FUTURE]: 'x', [LIVES]: true } } });
        const page = await openLoadedPage(shared);

        field(page, SHORTS).checked = true;
        clickSave(page);
        await settle();
        expect(shared.sync.settings).toMatchObject({ [FUTURE]: 'x', [LIVES]: true, [SHORTS]: true });
    });

    test('#2 an emptied number field is an edit, though it would save as the default', async () => {
        const RATE = 'settings.hide.watched.refresh.rate';
        const shared = createSharedStorage({ sync: { settings: {} } });
        const page = await openLoadedPage(shared);
        expect(field(page, RATE).value).toBe('3000');

        type(page, RATE, '');
        await saveElsewhere(openDevice(shared), { [RATE]: 4000 });
        expect(field(page, RATE).value).toBe('');
    });

    test('#6 the page\'s own language check at load does not reload over an edit', async () => {
        const shared = createSharedStorage({ sync: { settings: {} } });
        const page = await openLoadedPage(shared);
        // pages/i18n.js reads sync with the promise API
        page.context.browser = { storage: { sync: { get: () => Promise.resolve({ settings: { 'settings.ui.language': 'cs' } }) } } };
        field(page, SHORTS).checked = true;
        page.run(fs.readFileSync(path.join(process.env.YBS_SOURCE_ROOT || ROOT, 'pages/i18n.js'), 'utf8'));
        await settle();
        expect(page.context.location.reload).not.toHaveBeenCalled();

        field(page, SHORTS).checked = false;
        page.run('checkPageUiLanguage()');
        await settle();
        expect(page.context.location.reload).toHaveBeenCalledTimes(1);
    });

    test('#6 two settings tabs both reload into a language saved elsewhere', async () => {
        const shared = createSharedStorage({ sync: { settings: {} } });
        const first = await openLoadedPage(shared, 'settings');
        const second = await openLoadedPage(shared, 'settings2');
        // one localStorage for all pages of the extension
        second.context.localStorage = first.context.localStorage;
        first.run('loadPageUiLanguage()');
        second.run('loadPageUiLanguage()');

        await saveElsewhere(openDevice(shared), { 'settings.ui.language': 'de' });
        expect(first.context.location.reload).toHaveBeenCalledTimes(1);
        expect(second.context.location.reload).toHaveBeenCalledTimes(1);
    });

    test('#8 #13 a page type turned on during a navigation that is cancelled starts the feed', async () => {
        const off = { 'settings.hide.watched.support.home': false };
        const shared = createSharedStorage({ local: { settings_cache: off }, sync: { settings: off } });
        const tab = openTab(shared, { url: '/' });
        await until(() => tab.get('settingsLoaded'));
        await settle();
        tab.run('removeControlsOnNavigateStart()');

        await saveElsewhere(openDevice(shared), { 'settings.hide.watched.support.home': true });
        expect(tab.get('feedObserver')).toBeNull();

        tab.run('restoreControlsAfterAbortedNavigation()');
        await until(() => tab.get('feedObserver') != null);
        expect(hideWatchedToggles()).toBe(1);
        expect(tab.run('getPopupStatus().pageKind')).toBe('feed');
    });

    test('#9 a page type turned off and on again keeps Hide watched as the user left it, without keep-state too', async () => {
        const stored = { 'settings.hide.watched.keep.state': false };
        const shared = createSharedStorage({ local: { settings_cache: stored }, sync: { settings: stored } });
        const tab = await openFeed(shared, { url: '/' });
        const device = openDevice(shared);
        tab.run('hideWatchedChanged()');
        expect(tab.get('hideWatched')).toBe(false);

        await saveElsewhere(device, { ...stored, 'settings.hide.watched.support.home': false });
        await saveElsewhere(device, stored);
        await until(() => tab.get('feedObserver') != null);
        expect(tab.get('hideWatched')).toBe(false);
    });

    test('#15 the feed has its controls and buttons while sync is still to answer; YouTube-watched cards wait', async () => {
        const PROGRESS_BAR = '<yt-thumbnail-overlay-progress-bar-view-model><div class="ytThumbnailOverlayProgressBarHost' +
            'WatchedProgressBarSegment"></div></yt-thumbnail-overlay-progress-bar-view-model>';
        const html = FEED_HTML.replace(new RegExp(`(<a href="/watch\\?v=${THREE}"[^>]*>.*?)(</yt-thumbnail-view-model>)`), `$1${PROGRESS_BAR}$2`);
        const on = { 'settings.mark.watched.youtube.watched': true };
        const shared = createSharedStorage({ local: { settings_cache: on }, sync: { settings: on } });
        const release = holdCall(shared, settingsRead('tab'));
        const tab = openTab(shared, { html });
        await until(() => tab.get('settingsLoaded'));

        await tab.context.initSubs();
        await settle();
        expect(hideWatchedToggles()).toBe(1);
        expect(document.querySelectorAll('.subs-btn-container').length).toBeGreaterThan(0);
        expect(storedAsWatched(shared, tab, THREE)).toBe(false);
        expect(isHidden(card(THREE))).toBe(false);

        release();
        await until(() => storedAsWatched(shared, tab, THREE));
        expect(isHidden(card(THREE))).toBe(true);
    });
});

// Found by the second independent review (its reproductions, kept as written)
describe('second review findings', () => {
    const RATE='settings.hide.watched.refresh.rate', LANG='settings.ui.language', MARK='settings.mark.watched.youtube.watched', HOME='settings.hide.watched.support.home', KEEP='settings.hide.watched.keep.state';
    test('#1 #3 a number saved as its minimum shows it, is no edit and follows later changes',async()=>{
     const shared=createSharedStorage({sync:{settings:{[RATE]:4000}}}), page=await openLoadedPage(shared);
     type(page,RATE,'0');clickSave(page);await settle();
     expect(shared.sync.settings[RATE]).toBe(100);
     await saveElsewhere(openDevice(shared),{[RATE]:8000});
     field(page,SHORTS).checked=true; clickSave(page);await settle();
     expect([shared.sync.settings[RATE],field(page,RATE).value,page.run('hasUnsavedEdits()')]).toEqual([8000,'8000',false]);
    });
    test('#2 #5 a change from elsewhere while Save reads back what it wrote is what the form and the cache end with',async()=>{
     const shared=createSharedStorage({sync:{settings:{}}}), page=await openLoadedPage(shared);
     const device=openDevice(shared);
     let read=0; const release=holdCall(shared,call=>settingsRead('settings')(call) && ++read===2,{after:true});
     field(page,SHORTS).checked=true;clickSave(page);await settle();
     await saveElsewhere(device,{[SHORTS]:true,[LIVES]:true});
     expect(field(page,LIVES).checked).toBe(true);
     release();await settle();
     expect([shared.local.settings_cache,page.run('unsavedEdits()')]).toEqual([shared.sync.settings,{}]);
    });
    test('#15 settings removed from sync while the first read is pending: its older answer does not apply',async()=>{
     const shared=createSharedStorage({local:{settings_cache:{[AUTO_STORE]:false}},sync:{settings:{[AUTO_STORE]:true}}});
     const release=holdCall(shared,settingsRead('tab'),{after:true});
     const tab=openTab(shared,{url:'/watch?v='+VIDEO,html:''});await until(()=>tab.get('settingsLoaded'));tab.context.onVideoPage();
     const device=openDevice(shared); await new Promise(resolve=>device.browser.storage.sync.remove('settings',resolve));await settle();
     release();await settle();
     expect([tab.get('settings')[AUTO_STORE],!!shared.local['w'+VIDEO]]).toEqual([false,false]);
    });
    test('#9 a page type turned on for a page reached by navigation starts with the default, without keep-state',async()=>{
     const settings={[KEEP]:false,[HOME]:false};
     const shared=createSharedStorage({sync:{settings},local:{settings_cache:settings}}),tab=await openFeed(shared);
     tab.run('hideWatchedChanged()'); expect(tab.get('hideWatched')).toBe(false);
     tab.run('stopSubs()');window.history.replaceState({},'','/');
     await saveElsewhere(openDevice(shared),{...settings,[HOME]:true});await until(()=>!!tab.get('feedObserver'));
     expect(tab.run('getPopupStatus().hideWatched')).toBe(true);
    });
    const progressHTML=FEED_HTML.replace(new RegExp('(<a href="/watch\\?v='+TWO+'"[^>]*>.*?)(</yt-thumbnail-view-model>)'),'$1<div class="ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment"></div>$2');
    test('#15 a YouTube-watched card hidden by another filter before sync answered is stored afterwards',async()=>{
     const settings={[MARK]:true,[PATTERNS]:'video two'};
     const shared=createSharedStorage({sync:{settings},local:{settings_cache:settings}});
     const release=holdCall(shared,settingsRead('tab')); const tab=await openFeed(shared,{html:progressHTML});
     expect(isHidden(card(TWO))).toBe(true);
     release();await settle();expect(tab.run("isYouTubeWatched(document.querySelector('a[href*=\""+TWO+"\"]').closest('ytd-rich-item-renderer'))")).toBe(true);
     tab.run('removeWatchedAndAddButton(); removeWatchedAndAddButton()');
     expect(!!tab.get('watchedVideos')['w'+TWO]).toBe(true);
    });
    test('#8 #15 sync turning the page type off (with a new language) stores nothing from that page',async()=>{
     const settings={[MARK]:true,[HOME]:false,[LANG]:'cs'};
     const shared=createSharedStorage({sync:{settings},local:{settings_cache:{[HOME]:true}}});
     const release=holdCall(shared,settingsRead('tab'));const tab=await openFeed(shared,{url:'/',html:progressHTML});
     release();await settle();
     expect(tab.get('feedObserver')).toBeNull();
     expect(!!shared.local['w'+TWO]).toBe(false);
    });
    test('#6 the page\'s own language check does not reload while a save runs',async()=>{
     const shared=createSharedStorage({sync:{settings:{[LANG]:'cs',[LIVES]:false}}});
     const page=await openLoadedPage(shared);
     let answer; const promise=new Promise(resolve=>answer=resolve);
     page.context.browser={storage:{sync:{get:()=>promise}}};
     page.run(fs.readFileSync(path.join(process.env.YBS_SOURCE_ROOT || ROOT, 'pages/i18n.js'),'utf8'));
     const release=holdCall(shared,syncSettingsWrite('settings'));
     field(page,LIVES).checked=true; clickSave(page);await settle();
     field(page,LIVES).checked=false;
     answer({settings:{[LANG]:'cs',[LIVES]:false}});await settle();const calls=page.context.location.reload.mock.calls.length;
     release();await settle();
     expect(page.run('unsavedEdits()')).toEqual({[LIVES]:false});
     expect(calls).toBe(0);
    });
    test('#7a the collaboration filter turned on live acts when the subscription list arrives',async()=>{
     const settings={[RATE]:90000};
     const shared=createSharedStorage({sync:{settings},local:{settings_cache:settings}}); const tab=await openFeed(shared);
     card(TWO).dataset.posterChannelId='absent';card(TWO).dataset.posterChannelVideo=TWO;card(TWO).appendChild(document.createElement('yt-avatar-stack-view-model'));
     await saveElsewhere(openDevice(shared),{...settings,'settings.hide.collabs.unsubscribed':true});
     expect(isHidden(card(TWO))).toBe(false);document.documentElement.dataset.ytBetterSubsCache='["other"]';
     await new Promise(resolve=>setTimeout(resolve,630));expect(isHidden(card(TWO))).toBe(true);
     delete document.documentElement.dataset.ytBetterSubsCache;
    });
    test('#2 fields the form itself updated while a save ran are not edits',async()=>{
     const shared=createSharedStorage({sync:{settings:{}}});const page=await openLoadedPage(shared);const device=openDevice(shared);
     const release=holdCall(shared,syncSettingsWrite('settings'),{after:true});
     field(page,SHORTS).checked=true; clickSave(page);await settle();
     await saveElsewhere(device,{[SHORTS]:true,[LIVES]:true});
     await saveElsewhere(device,{[SHORTS]:true,[LIVES]:false});
     release();await settle();
     expect([field(page,LIVES).checked,page.run('unsavedEdits()')]).toEqual([false,{}]);
    });
    test('#6 the echo of a language save does not reload before the notice could be read (callback-first)',async()=>{
     const shared=createSharedStorage({order:'callback-first',sync:{settings:{}}});const page=await openLoadedPage(shared);
     field(page,LANG).value='cs';clickSave(page);await settle();
     expect(page.context.location.reload).not.toHaveBeenCalled();
    });
    test('#2 #3 a field the echo updated during a save follows a later change, and the next Save keeps it',async()=>{
     const shared=createSharedStorage({local:{settings_cache:{[LIVES]:false}},sync:{settings:{[LIVES]:true}}});
     const releaseRead=holdCall(shared,settingsRead('settings')); const page=await openLoadedPage(shared), device=openDevice(shared);
     const releaseWrite=holdCall(shared,syncSettingsWrite('settings'),{after:true});
     field(page,SHORTS).checked=true; clickSave(page);await settle();
     expect(field(page,LIVES).checked).toBe(true);
     await saveElsewhere(device,{[SHORTS]:true,[LIVES]:false});
     releaseWrite();await settle();releaseRead();await settle();
     clickSave(page);await settle();
     expect(shared.sync.settings[LIVES]).toBe(false);
    });
    test('#5 with every cache write failing the save still counts, and the next page repairs the cache',async()=>{
     const shared=createSharedStorage({sync:{settings:{[LIVES]:true}}});
     const page=await openLoadedPage(shared);
     for(let i=0;i<2;i++)shared.faults.push({match:call=>call.context==='settings' && call.area==='local' && call.method==='set' && 'settings_cache' in call.arg,message:'storage full'});
     field(page,SHORTS).checked=true;clickSave(page);await settle();
     expect(shared.local.settings_cache).toEqual({[LIVES]:true});
     expect(toasts(page)).toEqual([{text:'Settings saved successfully',error:false}]);
     await openLoadedPage(shared,'second');expect(shared.local.settings_cache).toEqual(shared.sync.settings);
    });

    test('#6 a language saved while the first sync read had failed is followed after the notice', async () => {
        jest.useFakeTimers();
        const shared = createSharedStorage({ local: { settings_cache: {} }, sync: { settings: { [LANG]: 'cs' } } });
        shared.faults.push({ match: settingsRead('settings'), message: 'sync is unavailable' });
        const page = openSettingsPage(shared);
        await jest.advanceTimersByTimeAsync(20);
        expect(field(page, LANG).value).toBe('');

        field(page, LANG).value = 'cs';
        clickSave(page);
        await jest.advanceTimersByTimeAsync(1000);
        expect(page.context.location.reload).toHaveBeenCalledTimes(1);
        expect(page.context.localStorage.getItem('ui.language')).toBe('cs');
    });

    test('#9 a page type turned off while its feed was still starting, then on: the default, without keep-state', async () => {
        const settings = { [KEEP]: false };
        const shared = createSharedStorage({ sync: { settings }, local: { settings_cache: settings } });
        const tab = await openFeed(shared);
        tab.run('hideWatchedChanged()');
        tab.run('stopSubs()');
        window.history.replaceState({}, '', '/');
        const release = holdCall(shared, call => call.context === 'tab' && call.area === 'local' && call.method === 'get');
        const init = tab.context.initSubs();
        const device = openDevice(shared);
        await saveElsewhere(device, { ...settings, [HOME]: false });
        release();
        await init;
        await saveElsewhere(device, settings);
        await until(() => !!tab.get('feedObserver'));
        expect(tab.get('hideWatched')).toBe(true);
    });
});
