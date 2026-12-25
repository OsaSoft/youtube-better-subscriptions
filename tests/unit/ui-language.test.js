/**
 * The interface language chosen in settings (settings.ui.language, #309) in place of the browser's:
 * util.js reads that language's messages itself, since browser.i18n only knows the browser's.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { loadSource, loadUtil, loadSettingsLoader } = require('../helpers/load-source');
const { createI18nMock } = require('../mocks/browser-api');

const ROOT = path.join(__dirname, '../..');
const readCatalog = language => JSON.parse(fs.readFileSync(path.join(ROOT, '_locales', language, 'messages.json'), 'utf8'));
const catalogsFor = language => (language === 'en' ? ['en'] : [language, 'en']).map(readCatalog);

describe('language setting', () => {
    let util;

    beforeEach(() => {
        util = loadUtil();
    });

    afterEach(() => {
        util.setUiCatalogs(null);
    });

    test('offers exactly the languages in _locales, and the background serves the same ones', () => {
        const folders = fs.readdirSync(path.join(ROOT, '_locales')).sort();
        expect(Object.keys(UI_LANGUAGES).sort()).toEqual(folders);

        const background = fs.readFileSync(path.join(ROOT, 'pages/background.js'), 'utf8');
        const codes = JSON.parse(background.match(/const UI_LANGUAGE_CODES = (\[[^\]]*\])/)[1]);
        expect(codes.sort()).toEqual(folders);

        const html = fs.readFileSync(path.join(ROOT, 'pages/settings/settings.html'), 'utf8');
        const select = html.match(/<select id="settings\.ui\.language"[\s\S]*?<\/select>/)[0];
        const values = [...select.matchAll(/value="([^"]*)"/g)].map(m => m[1]);
        expect(values).toEqual(['', ...Object.keys(UI_LANGUAGES)]);
    });

    test('the browser language is the default', () => {
        expect(DEFAULT_SETTINGS['settings.ui.language']).toBe('');
    });

    // browser.i18n is the model: for every message and both kinds of placeholders, the language read
    // from messages.json gives what the browser gives in that language
    test.each(['en', 'de', 'es', 'cs'])('%s reads as the browser would show it', language => {
        const browserI18n = createI18nMock(language);
        util.setUiCatalogs(language, catalogsFor(language));
        const args = ['A$1', '2', 'C'];
        for (const key of Object.keys(readCatalog('en'))) {
            expect([key, util.msg(key, args)]).toEqual([key, browserI18n.getMessage(key, args) || key]);
            // keys are case-insensitive, as in the browser
            expect(util.msg(key.toUpperCase(), args)).toBe(util.msg(key, args));
        }
    });

    test('a chosen language wins over the browser, with its plurals and number format', () => {
        global.browser.i18n = createI18nMock('de');
        util.setUiCatalogs('cs', catalogsFor('cs'));

        expect(util.uiLocale()).toBe('cs');
        expect(util.msg('subs_hideWatched')).toBe(readCatalog('cs').subs_hideWatched.message);
        // Czech has a form for 2-4
        expect(util.msgCount('settings_toastExported', 3)).toMatch(/^.*3 videa/);
        expect(util.msgCount('settings_toastExported', 1234)).toMatch(/1 234 videí/);
        expect(util.msgCount('subs_markAllDone', 1)).toBe('1 video označeno jako zhlédnuté');
        expect(util.msgCount('subs_markAllDone', 3)).toBe('3 videa označena jako zhlédnutá');
        expect(util.msgCount('subs_markAllDone', 12)).toBe('12 videí označeno jako zhlédnutá');
    });

    test('English fills in a message the chosen language lacks, never the browser language', () => {
        global.browser.i18n = createI18nMock('de');
        const czech = readCatalog('cs');
        delete czech.subs_hideWatched;
        util.setUiCatalogs('cs', [czech, readCatalog('en')]);

        expect(util.msg('subs_hideWatched')).toBe('Hide watched');
        expect(util.msg('no_such_message')).toBe('no_such_message');
    });

    test('an unknown language or no messages is the browser language', () => {
        global.browser.i18n = createI18nMock('de');
        util.setUiCatalogs('xx', catalogsFor('cs'));
        expect(util.msg('subs_hideWatched')).toBe('Gesehene ausblenden');
        util.setUiCatalogs('cs', null);
        expect(util.msg('subs_hideWatched')).toBe('Gesehene ausblenden');
    });
});

describe('content scripts', () => {
    // The chosen language's messages arrive after the scripts load (settingsLoader.js asks the
    // background), so no script may look a message up while it loads: the text would stay in the
    // browser language. All of them run in one context in manifest order, as in the browser.
    test('look no message up while they load', () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
        const scripts = manifest.content_scripts.flatMap(entry => entry.js);
        const calls = [];
        const context = vm.createContext({
            ...global, console, document, window, navigator, location: window.location, URL, URLSearchParams,
            MutationObserver, IntersectionObserver: class { observe() {} disconnect() {} },
            requestAnimationFrame: callback => setTimeout(callback, 0),
            setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
            browser: global.browser, chrome: global.browser,
        });
        const errors = [];
        for (const file of scripts) {
            try {
                vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
            } catch (e) {
                errors.push(file + ': ' + e.message);
            }
            if (file === 'util.js') {
                // from here on, record every lookup
                vm.runInContext('msg = (key) => { __calls.push("msg(" + key + ")"); return key; };' +
                    'msgCount = (key) => { __calls.push("msgCount(" + key + ")"); return key; };', Object.assign(context, { __calls: calls }));
            }
        }
        expect(errors).toEqual([]);
        expect(calls).toEqual([]);
    });
});

describe('settingsLoader with a chosen language', () => {
    let ctx;
    let loaded;

    function load() {
        ctx = loadSettingsLoader(false);
        loaded = jest.fn(() => calledWith.push(msg('subs_hideWatched')));
        ctx.__loaded = loaded;
        vm.runInContext('settingsLoadedCallbacks.push(__loaded)', ctx);
        return ctx.loadSettings();
    }
    let calledWith;

    beforeEach(() => {
        loadUtil();
        global.browser.i18n = createI18nMock('en');
        calledWith = [];
    });

    afterEach(() => {
        setUiCatalogs(null);
    });

    test('the settings are applied once the language\'s messages are in', async () => {
        browser._setLocalStore({ [SETTINGS_LOCAL_KEY]: { 'settings.ui.language': 'cs' } });
        browser._setSyncStore({ [SETTINGS_KEY]: { 'settings.ui.language': 'cs' } });
        browser.runtime.sendMessage.mockImplementation(() => Promise.resolve(catalogsFor('cs')));

        await load();
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ action: 'getUiCatalogs', language: 'cs' });
        expect(calledWith).toEqual([readCatalog('cs').subs_hideWatched.message]);
    });

    test('without the messages they are applied anyway, in the browser language', async () => {
        browser._setLocalStore({ [SETTINGS_LOCAL_KEY]: { 'settings.ui.language': 'cs' } });
        browser._setSyncStore({ [SETTINGS_KEY]: { 'settings.ui.language': 'cs' } });
        browser.runtime.sendMessage.mockImplementation(() => Promise.reject(new Error('no background')));

        await load();
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(calledWith).toEqual(['Hide watched']);
    });

    test('a newer language wins over an older one answered late', async () => {
        // the cache still says Czech, sync already says the browser language
        browser._setLocalStore({ [SETTINGS_LOCAL_KEY]: { 'settings.ui.language': 'cs' } });
        browser._setSyncStore({ [SETTINGS_KEY]: { 'settings.ui.language': '' } });
        let answerCzech;
        browser.runtime.sendMessage.mockImplementation(() => new Promise(resolve => { answerCzech = resolve; }));
        const rebuilt = jest.fn(() => calledWith.push('rebuilt: ' + msg('subs_hideWatched')));

        const loading = load();
        vm.runInContext('settingsChangedCallbacks', ctx).push(rebuilt);
        await loading;
        await new Promise(resolve => setTimeout(resolve, 0));
        // sync answered first: nothing is rebuilt before the cached settings are applied
        expect(rebuilt).not.toHaveBeenCalled();

        answerCzech(catalogsFor('cs'));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(calledWith).toEqual([readCatalog('cs').subs_hideWatched.message, 'rebuilt: Hide watched']);
        expect(msg('subs_hideWatched')).toBe('Hide watched');
    });

    test('with the browser language nothing is waited for', async () => {
        browser._setLocalStore({ [SETTINGS_LOCAL_KEY]: { 'settings.hide.shorts': true } });
        browser._setSyncStore({ [SETTINGS_KEY]: { 'settings.hide.shorts': true } });

        await load();

        expect(loaded).toHaveBeenCalledTimes(1);
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    });
});
