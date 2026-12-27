/**
 * Loading pages as the browser does: content scripts from the manifest, the extension's pages
 * from the <script> tags of their HTML, the background, and the two browser flavours.
 */

const fs = require('fs');
const path = require('path');
const { createWorld, REPO_ROOT } = require('..');

const FEED_URL = 'https://www.youtube.com/feed/subscriptions';
const FEED = 'subscription-feed-2026.html';
const PREFIX = 'osasoft-better-subscriptions_';

const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
// The files a page's HTML names, resolved against the page, in document order
function scriptTags(page) {
    const html = fs.readFileSync(path.join(REPO_ROOT, page), 'utf8');
    return [...html.matchAll(/<script\s+src="([^"]+)"/g)].map(match => path.posix.normalize(path.posix.join(path.posix.dirname(page), match[1])));
}

describe('content scripts', () => {
    test('are the manifest\'s list, in its order', async () => {
        const world = createWorld();
        const tab = await world.openTab(FEED_URL, { fixture: FEED });

        expect(tab.scripts).toEqual(manifest.content_scripts[0].js);
        expect(tab.scripts.length).toBeGreaterThan(10);
    });

    test('share one global scope: a let one file reassigns is what the others read', async () => {
        const world = createWorld({
            local: { wtestVid_001: Date.UTC(2026, 10, 1) },
            sync: { settings: { 'settings.log.level': 4 } },
        });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        // while the files load, nothing has been read yet
        expect(tab.get('watchedVideos')).toEqual({});
        expect(tab.window.getLogLevel()).toBe(1);

        await world.settle();

        // settingsLoader.js replaced `settings`; util.js, loaded before it, reads the new object
        expect(tab.window.getLogLevel()).toBe(4);
        // common.js replaced `watchedVideos`; popupStatus.js and videos/Video.js see the loaded history
        expect(tab.window.getPopupStatus()).toMatchObject({ pageKind: 'feed', counts: { watched: 1 }, total: 1 });
        // a function declaration is a property of the global object, a let is not
        expect(typeof tab.window.loadWatchedVideos).toBe('function');
        expect(tab.window.watchedVideos).toBeUndefined();
    });

    test('popupStatus.js reads the history common.js loads later, through the shared binding', async () => {
        const world = createWorld({
            local: { wtestVid_009: Date.UTC(2026, 10, 1) },
            sync: { settings: { 'settings.hide.watched.auto.store': false } },
        });
        const tab = await world.openTab('https://www.youtube.com/watch?v=testVid_009');
        await world.settle();
        // with auto-store off a watch page doesn't load the history by itself
        const before = tab.get('watchedVideos');
        expect(tab.window.getPopupStatus()).toMatchObject({ pageKind: 'watch', recordsWatched: false });

        tab.window.loadWatchedVideos();
        await world.settle();

        // common.js assigned a new object to `watchedVideos`; popupStatus.js reads that one
        expect(tab.get('watchedVideos')).not.toBe(before);
        expect(tab.window.getPopupStatus()).toMatchObject({ pageKind: 'watch', recordsWatched: true });
    });

    test('a file that needs a later one fails as in the browser', async () => {
        const js = manifest.content_scripts[0].js;
        const wrongOrder = ['util.js', 'settingsLoader.js', ...js.filter(file => file !== 'util.js' && file !== 'settingsLoader.js')];
        const world = createWorld({ manifest: { ...manifest, content_scripts: [{ ...manifest.content_scripts[0], js: wrongOrder }] } });

        const tab = await world.openTab(FEED_URL, { fixture: FEED });

        const errors = world.claimErrors(/DEFAULT_SETTINGS is not defined/, { context: tab.name, kind: 'uncaught' });
        expect(errors[0].error.name).toBe('ReferenceError');
        expect(errors[0].where).toBe('loading settingsLoader.js');
        // the browser goes on with the next file, and so does the harness
        expect(tab.scripts).toEqual(wrongOrder);
        world.takeErrors(() => true);
    });

    test('a top-level let declared twice is a SyntaxError', async () => {
        const world = createWorld({ manifest: { ...manifest, content_scripts: [{ ...manifest.content_scripts[0], js: ['util.js', 'util.js'] }] } });

        await world.openTab(FEED_URL);

        const [error] = world.claimErrors(/has already been declared/);
        expect(error.error.name).toBe('SyntaxError');
    });

    test('run only where the manifest\'s matches say', async () => {
        const world = createWorld();

        const elsewhere = await world.openTab('https://example.org/watch?v=abc');
        const music = await world.openTab('https://music.youtube.com/playlist?list=PL1');

        expect(elsewhere.scripts).toEqual([]);
        expect(elsewhere.window.chrome).toBeUndefined();
        expect(music.scripts).toEqual(manifest.content_scripts[0].js);
    });

    test('get the extension API of a content script: no tabs, no openOptionsPage', async () => {
        const world = createWorld();
        const tab = await world.openTab(FEED_URL, { fixture: FEED });

        expect(tab.api.tabs).toBeUndefined();
        expect(tab.api.runtime.openOptionsPage).toBeUndefined();
        expect(tab.api.runtime.id).toBe(world.extensionId);
        expect(tab.eval('typeof browser')).toBe('undefined');
    });

    test('can fetch only the files the manifest makes web accessible', async () => {
        const world = createWorld();
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        const results = {};

        tab.window.fetch(tab.api.runtime.getURL('images/markunwatched.svg')).then(response => response.text()).then(text => { results.image = text.includes('<svg'); });
        tab.window.fetch(tab.api.runtime.getURL('_locales/en/messages.json')).catch(error => { results.locale = error.message; });
        await world.settle();

        expect(results).toEqual({ image: true, locale: 'Failed to fetch' });
    });

    test('have no network: XMLHttpRequest serves web-accessible extension files only', async () => {
        const world = createWorld();
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        const request = url => tab.eval(`(() => { const r = new XMLHttpRequest(); r.open("GET", ${JSON.stringify(url)}, false); try { r.send(); return r.status; } catch (e) { return e.name; } })()`);

        expect(request(tab.api.runtime.getURL('images/markunwatched.svg'))).toBe(200);
        expect(request(tab.api.runtime.getURL('_locales/en/messages.json'))).toBe('NetworkError');
        expect(request('https://www.youtube.com/youtubei/v1/browse')).toBe('NetworkError');
    });

    test('follow a navigation inside YouTube', async () => {
        const world = createWorld();
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.settle();
        expect(tab.$('#' + PREFIX + 'hide-watched-toggle')).not.toBeNull();

        tab.navigate('/watch?v=testVid_009', { body: '<ytd-app><div id="player"></div></ytd-app>' });
        // pageHandler.js waits 100 ms for the URL to settle
        await world.advance(100);

        expect(tab.url()).toBe('https://www.youtube.com/watch?v=testVid_009');
        expect(world.storage.local).toHaveProperty('wtestVid_009');
    });
});

describe('extension pages', () => {
    test.each(['pages/settings/settings.html', 'pages/popup/popup.html', 'pages/changelog.html'])('%s runs the scripts its HTML names, in order', async (file) => {
        const world = createWorld();

        const page = await world.openPage(file);
        await world.settle();

        expect(page.scripts).toEqual(scriptTags(file));
        expect(page.scripts.length).toBeGreaterThan(2);
        expect(page.url()).toBe('chrome-extension://' + world.extensionId + '/' + file);
    });

    test('the settings page, which loads common.js before util.js, shows the stored settings', async () => {
        const settings = { 'settings.hide.shorts': true, 'settings.hide.watched.refresh.rate': 5000 };
        const world = createWorld({ sync: { settings } });

        const page = await world.openSettings();
        expect(page.scripts.indexOf('common.js')).toBeLessThan(page.scripts.indexOf('util.js'));
        await world.settle();

        expect(page.$('.settings-list').classList.contains('hidden')).toBe(false);
        expect(page.$('.loading-spinner').classList.contains('hidden')).toBe(true);
        expect(page.document.getElementById('settings.hide.shorts').checked).toBe(true);
        expect(page.document.getElementById('settings.hide.lives').checked).toBe(false);
        expect(world.storage.local.settings_cache).toEqual(settings);
    });

    test('scripts see readyState "loading", then DOMContentLoaded and load fire once each', async () => {
        const world = createWorld({ root: REPO_ROOT });

        const page = await world.openPage('tests/harness/examples/pages/probe.html');
        await world.settle();

        expect(page.get('probeLog')).toEqual([
            'first: readyState=loading, second=undefined',
            'first\'s promise reactions',
            'second: first\'s let is shared (true)',
            'last: readyState=loading',
            'readystatechange: readyState=interactive',
            'deferred: readyState=interactive',
            'DOMContentLoaded: readyState=interactive',
            'readystatechange: readyState=complete',
            'load: readyState=complete',
            'storage answered',
        ]);
        expect(page.window.probeSecond()).toBe('second');
    });

    test('a storage answer can arrive between two script tags', async () => {
        const world = createWorld({ root: REPO_ROOT });

        const page = await world.openPage('tests/harness/examples/pages/probe.html', { yieldBetweenScripts: true });

        expect(page.get('probeLog').slice(0, 4)).toEqual([
            'first: readyState=loading, second=undefined',
            'first\'s promise reactions',
            'storage answered',
            'second: first\'s let is shared (true)',
        ]);
    });

    test('an inline script does not run and a missing file is reported', async () => {
        const world = createWorld({ root: REPO_ROOT });

        const page = await world.openPage('tests/harness/examples/pages/broken.html');

        expect(page.window.inlineRan).toBeUndefined();
        expect(world.claimErrors(/Refused to execute inline script/, { kind: 'csp' })).toHaveLength(1);
        expect(world.claimErrors(/missing\.js/, { kind: 'load' })).toHaveLength(1);
        expect(page.scripts).toEqual(['tests/harness/examples/pages/probe-first.js']);
    });

    test('share one localStorage, and a page that reloads itself is counted', async () => {
        const world = createWorld({ sync: { settings: { 'settings.ui.language': 'de' } } });

        // pages/i18n.js finds the language setting differs from the page's copy and reloads the page
        const first = await world.openSettings();
        await world.settle();
        expect(first.navigations).toBe(1);
        expect(first.$('#settings-save').textContent.trim()).toBe('Save Settings');

        // the page as loaded again: util.js reads the German messages before the first paint
        const second = await world.openSettings({ name: 'settings-again' });
        await world.settle();
        expect(second.window.localStorage.getItem('ui.language')).toBe('de');
        expect(second.navigations).toBe(0);
        expect(second.$('#settings-save').textContent.trim()).toBe('Einstellungen speichern');
    });
});

describe('a page that closes itself', () => {
    test('the popup is gone once it has opened the settings', async () => {
        const world = createWorld();
        const popup = await world.openPopup();
        await world.settle();
        const afterClose = jest.fn();
        popup.document.addEventListener('click', afterClose);

        popup.click('#popup-open-settings');
        await world.settle();

        expect(world.optionsPageOpened).toBe(1);
        expect(popup.windowClosed).toBe(true);
        expect(popup.closed).toBe(true);
        expect(world.contexts).not.toContain(popup);
        // a closed document's listeners are dead
        afterClose.mockClear();
        popup.document.body.click();
        expect(afterClose).not.toHaveBeenCalled();
    });
});

describe('the background', () => {
    test('is a worker without window or document', () => {
        const world = createWorld();

        const background = world.startBackground();

        // the worker's own file, and what it loads with importScripts()
        expect(background.scripts).toEqual([manifest.background.service_worker, 'historyCore.js', 'pages/historyWriter.js']);
        expect(background.eval('[typeof window, typeof document, typeof self, typeof chrome.tabs.create]')).toEqual(['undefined', 'undefined', 'object', 'function']);
    });

    test('on install opens the changelog and remembers the manifest\'s version', async () => {
        const world = createWorld();
        const background = world.startBackground();

        background.install({ reason: 'install' });
        await world.settle();

        expect(world.createdTabs.map(tab => tab.url)).toEqual(['pages/changelog.html']);
        expect(world.storage.local['changelog.lastShown']).toBe(manifest.version);
    });

    test('on update follows the user\'s setting', async () => {
        const world = createWorld({
            local: { 'changelog.lastShown': '0.0.1' },
            sync: { settings: { 'settings.changelog.auto.open': false } },
        });
        const background = world.startBackground();

        background.install({ reason: 'update', previousVersion: '0.0.1' });
        await world.settle();

        expect(world.createdTabs).toEqual([]);
        expect(world.storage.local['changelog.lastShown']).toBe(manifest.version);
    });
});

describe('browser flavours', () => {
    test('Chrome: the chrome namespace only, chrome-extension:// URLs, limits as properties', () => {
        const world = createWorld();
        const page = world.openBlank();

        expect(page.eval('typeof browser')).toBe('undefined');
        expect(page.api.runtime.getURL('a.png')).toBe('chrome-extension://' + world.extensionId + '/a.png');
        expect(page.api.storage.sync.QUOTA_BYTES).toBe(102400);
        expect(page.api.storage.sync.QUOTA_BYTES_PER_ITEM).toBe(8192);
        expect(page.api.storage.sync.MAX_ITEMS).toBe(512);
        expect(page.api.storage.local.QUOTA_BYTES).toBe(10485760);
    });

    test('Firefox: browser and chrome, moz-extension:// URLs, a background page', async () => {
        const world = createWorld({ flavour: 'firefox' });
        const page = world.openBlank();
        const background = world.startBackground();

        expect(page.eval('browser === chrome')).toBe(true);
        expect(page.api.runtime.getURL('a.png')).toBe('moz-extension://' + world.extensionId + '/a.png');
        expect(page.api.storage.sync.QUOTA_BYTES).toBeUndefined();
        expect(background.scripts).toEqual(manifest.background.scripts);
        expect(background.eval('typeof document')).toBe('object');

        // the shipped content scripts pick `browser` there
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.settle();
        expect(tab.eval('brwsr === browser')).toBe(true);
        expect(tab.$('#' + PREFIX + 'hide-watched-toggle')).not.toBeNull();
    });
});
