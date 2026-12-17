/**
 * The interface in German (#309): a browser in German gets the German messages in the controls on
 * YouTube and on the extension's pages, with German plurals and number format.
 */

const fs = require('fs');
const path = require('path');
const { loadSource, readBinding, loadUtil, loadCommon, loadQueries, loadSubscriptionsVideo, loadSubsUI, loadLayoutCheck } = require('../helpers/load-source');
const { createI18nMock } = require('../mocks/browser-api');

const ROOT = path.join(__dirname, '../..');
const PREFIX = "osasoft-better-subscriptions_";

function useGerman() {
    global.browser.i18n = createI18nMock('de');
    global.chrome = global.browser;
    loadUtil();
}

// The page as the browser parses it, in place of the test document
function openPage(file) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    document.replaceChild(document.adoptNode(parsed.documentElement), document.documentElement);
}

function localize() {
    loadSource('pages/i18n.js', { msg: global.msg, uiLocale: global.uiLocale });
}

describe('controls on YouTube in German', () => {
    let ui;

    beforeEach(() => {
        useGerman();
        global.isSubscriptionsPage = () => true;
        global.getCurrentPage = () => '/feed/subscriptions';
        const browse = document.createElement('ytd-browse');
        browse.setAttribute('page-subtype', 'subscriptions');
        document.body.appendChild(browse);
        loadQueries();
        loadSubscriptionsVideo();
    });

    test('the header controls and the stop-loading button', () => {
        ui = loadSubsUI();
        ui.buildUI();

        expect(document.getElementById(PREFIX + 'hide-watched-toggle-label').textContent).toBe('Gesehene ausblenden');
        expect(document.getElementById(PREFIX + 'subs-grid-menu-mark-all').textContent).toBe('Alle als gesehen markieren');
        const stop = document.getElementById(PREFIX + 'stop-loading-older');
        expect(stop.getAttribute('aria-label')).toBe('Ältere Videos nicht mehr laden');
        stop.click();
        expect(stop.getAttribute('aria-label')).toBe('Ältere Videos wieder laden');
    });

    test('the buttons on a card name themselves in German', () => {
        ui = loadSubsUI();
        const card = document.createElement('div');
        const watched = ui.buildMarkWatchedButton(document.createElement('div'), card, 'dQw4w9WgXcQ');
        const button = watched.querySelector('button');
        expect(button.getAttribute('title')).toBe('Als gesehen markieren');
        expect(button.getAttribute('aria-label')).toBe('Als gesehen markieren');

        const unwatched = ui.buildMarkWatchedButton(document.createElement('div'), card, 'dQw4w9WgXcQ', false);
        expect(unwatched.querySelector('button').getAttribute('title')).toBe('Gesehen: klicke, um es als nicht gesehen zu markieren');
    });

    test('the WATCHED button of the row layout shows the German word', async () => {
        const svg = fs.readFileSync(path.join(ROOT, 'images/markunwatched.svg'), 'utf8');
        global.fetch = jest.fn(() => Promise.resolve({ text: () => Promise.resolve(svg) }));
        try {
            ui = loadSubsUI();
            ui.buildMarkWatchedButton(document.createElement('div'), document.createElement('div'), 'dQw4w9WgXcQ', false);
            ui.buildMarkWatchedButton(document.createElement('div'), document.createElement('div'), 'dQw4w9WgXcQ', false);
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(global.fetch).toHaveBeenCalledTimes(1);
            const css = document.getElementById(PREFIX + 'watched-badge-style').textContent;
            const mask = decodeURIComponent(css.match(/data:image\/svg\+xml,([^"]+)/)[1]);
            expect(mask).toContain('>GESEHEN</text>');
            expect(mask).not.toContain('WATCHED');
            expect(css).toContain('width: 95px');
        } finally {
            delete global.fetch;
            document.getElementById(PREFIX + 'watched-badge-style')?.remove();
        }
    });

    test('the layout warning is German, the issue it reports stays English', () => {
        loadLayoutCheck();
        expect(LAYOUT_WARNING_STRINGS.message).toBe('YouTube hat sein Layout geändert; Better Subscriptions funktioniert womöglich nicht.');
        expect(LAYOUT_WARNING_STRINGS.report).toBe('Problem melden');
        expect(LAYOUT_WARNING_STRINGS.dismiss).toBe('Schließen');
        const url = new URL(buildLayoutIssueUrl({youtubeVideos: 20, cards: 0, videoIds: 0}, '1.0.0', 'Chrome 140'));
        expect(url.searchParams.get('title')).toMatch(/^Layout change: /);
        expect(url.searchParams.get('body')).toContain('Extension version: 1.0.0');
    });

    test('the channel switch: its label and the list in its tooltip', () => {
        global.hidePremieres = true;
        global.hideLives = true;
        global.hideMembersOnly = true;
        ui = loadSubsUI();

        expect(ui.getChannelExceptionLabel()).toBe('Ausgeblendete hier zeigen');
        expect(formatList(ui.getActiveChannelFilterNames())).toBe('Premieren, Livestreams und Videos nur für Mitglieder');
        expect(msg('subs_exceptionOffTooltip', [formatList(ui.getActiveChannelFilterNames())]))
            .toBe('Aus: Premieren, Livestreams und Videos nur für Mitglieder dieses Kanals sind ausgeblendet. ' +
                'Klicke, um sie anzuzeigen (andere Kanäle bleiben gefiltert).');
    });
});

describe('settings page in German', () => {
    let english;

    beforeEach(() => {
        openPage('pages/settings/settings.html');
        english = new Map([...document.querySelectorAll('[data-i18n]')].map(elem => [elem, elem.textContent.trim()]));
        useGerman();
        localize();
    });

    test('the language, the title and the text', () => {
        expect(document.documentElement.getAttribute('lang')).toBe('de');
        expect(document.title).toBe('Einstellungen - Better Subscriptions for YouTube');
        expect(document.querySelector('.settings-card__title').textContent).toBe('Abo-Feed');
        expect(document.getElementById('settings-save').textContent.trim()).toBe('Einstellungen speichern');
        expect([...document.getElementById('settings.stop.loading.button.style').options].map(option => option.textContent))
            .toEqual(['Text', 'Symbol und Text', 'Nur Symbol', 'Aus']);
        expect(document.getElementById('channel-exceptions-input').getAttribute('placeholder')).toBe('@Handle oder Kanal-URL');
        expect(document.getElementById('clear-oldest-count').getAttribute('aria-label')).toBe('Anzahl der zu löschenden Videos');

        // nearly everything changed: what didn't is the same word in both languages
        const unchanged = [...english].filter(([elem, text]) => elem.textContent.trim() === text).map(([, text]) => text);
        expect(unchanged.sort()).toEqual(['Better Subscriptions for YouTube', 'Info', 'Text', 'Version', 'ms']);
    });

    test('child elements keep their place in the translation', () => {
        const description = document.getElementById('setting-hide-title-patterns-desc');
        expect([...description.querySelectorAll('code')].map(code => code.textContent)).toEqual(['trailer|teaser', '^live:', '\\blive\\b']);
        expect(description.textContent).toContain('also gehen auch trailer|teaser oder ^live:, und \\blive\\b findet ein ganzes Wort');

        // filled in later by settings.js: still there, by its id
        const version = document.getElementById('extension-version');
        expect(version.parentElement.getAttribute('data-i18n')).toBe('settings_footerVersion');
        expect(document.querySelector('input[name="clear-scope"][value="both"]').parentElement.textContent.trim())
            .toBe('Lokal und im Sync löschen');
    });
});

describe('settings page counts in German', () => {
    test('the sync status counts use a dot for thousands (1.234)', async () => {
        openPage('pages/settings/settings.html');
        useGerman();
        localize();
        const common = loadCommon();
        const local = {};
        for (let i = 0; i < 1234; i++) {
            local['w' + String(i).padStart(11, '0')] = 1;
        }
        brwsr._setLocalStore(local);
        const page = loadSource('pages/settings/settings.js', {
            log: global.log,
            logError: global.logError,
            brwsr: global.brwsr,
            syncStorageGet: global.syncStorageGet,
            localStorageGet: global.localStorageGet,
            getSyncCountWarning: common.getSyncCountWarning,
            getSyncDiagnostics: common.getSyncDiagnostics,
            SYNC_QUOTA_BYTES: readBinding(common, 'SYNC_QUOTA_BYTES'),
            VIDEO_WATCH_KEY: readBinding(common, 'VIDEO_WATCH_KEY'),
        });

        await page.runSyncDiagnostics();

        expect(document.getElementById('local-video-count').textContent).toBe('1.234');
        expect(document.getElementById('sync-video-count').textContent).toBe('0');
        expect(document.getElementById('sync-storage-usage').textContent).toMatch(/^\d+,\d KB \/ 100 KB$/);
        expect(document.getElementById('sync-result').textContent).toMatch(/^1\.234 Videos auf diesem Gerät sind noch nicht im Sync-Speicher\./);
    });
});

describe('toolbar popup in German', () => {
    test('the reasons and the sync status, with German plurals and numbers', () => {
        useGerman();
        const vm = require('vm');
        const context = { console, document, window, URLSearchParams, Promise, String, Number, Object, Boolean,
            Intl, browser: global.browser, logError: jest.fn() };
        vm.createContext(context);
        for (const file of ['util.js', 'pages/popup/strings.js', 'pages/popup/popup.js']) {
            vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
        }
        expect(context.reasonLabel('watched')).toBe('Gesehen');
        expect(context.reasonLabel('duration-shorter', { shorter: 10 })).toBe('Kürzer als 10 Min.');
        expect(context.reasonLabel('duration-longer', {})).toBe('Zu lang');
        expect(context.buildSyncText({ notSynced: 1234, quotaFull: false })).toBe('1.234 noch nicht synchronisiert');
        expect(context.buildSyncText({ notSynced: 0 })).toBe('Synchronisiert');
    });
});

describe('changelog page in German', () => {
    beforeEach(() => {
        openPage('pages/changelog.html');
        useGerman();
        localize();
    });

    test('the chrome is German, the release notes stay English', () => {
        expect(document.documentElement.getAttribute('lang')).toBe('de');
        expect(document.title).toBe('Neuigkeiten - Better Subscriptions for YouTube');
        expect(document.querySelector('.page-header__title').textContent).toBe('Danke, dass du Better Subscriptions nutzt!');
        expect(document.querySelector('.card--hero .card__title').textContent).toMatch(/^Neu in v\d+\.\d+\.\d+$/);

        const footer = document.querySelector('.page-footer__text');
        expect(footer.textContent).toBe('Schreib mir gern auf Twitter @Osa_Soft oder melde Probleme auf GitHub');
        expect([...footer.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual([
            'https://twitter.com/Osa_Soft',
            'https://github.com/OsaSoft/youtube-better-subscriptions/issues',
        ]);

        // the release notes are left as written in the page (English), whatever the latest entry says
        const source = new DOMParser().parseFromString(fs.readFileSync(path.join(ROOT, 'pages/changelog.html'), 'utf8'), 'text/html');
        const firstNote = (doc) => doc.querySelector('.version-entry__changes li').textContent;
        expect(firstNote(document)).toBe(firstNote(source));
        expect(document.querySelector('.changelog-content').getAttribute('lang')).toBe('en');
    });
});
