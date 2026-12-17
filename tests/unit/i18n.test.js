/**
 * Interface text (#309): every message the code and pages use exists in _locales/en, the other
 * locales only translate what English has, and the helpers in util.js pick plurals and formats.
 */

const fs = require('fs');
const path = require('path');
const { loadUtil } = require('../helpers/load-source');
const { createI18nMock } = require('../mocks/browser-api');

const ROOT = path.join(__dirname, '../..');
const LOCALES_DIR = path.join(ROOT, '_locales');
const SKIP_DIRS = new Set(['node_modules', 'tests', 'tools', 'pr-media', 'coverage', '.git', '.local', '.github']);

function listFiles(dir, extensions) {
    let files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(entry.name)) {
                files = files.concat(listFiles(path.join(dir, entry.name), extensions));
            }
        } else if (extensions.includes(path.extname(entry.name))) {
            files.push(path.join(dir, entry.name));
        }
    }
    return files;
}

const jsFiles = listFiles(ROOT, ['.js']).filter(file => path.relative(ROOT, file) !== 'jest.config.js');
const htmlFiles = listFiles(ROOT, ['.html']);
const read = file => fs.readFileSync(file, 'utf8');

function matchAll(text, regex) {
    return [...text.matchAll(regex)].map(match => match[1]);
}

// the call forms the code uses: msg("key"…), msgCount("key"…) and getMessage("key"…)
const msgKeys = new Set(jsFiles.flatMap(file => matchAll(read(file), /\bmsg\(\s*"([^"]+)"/g)));
const countKeys = new Set(jsFiles.flatMap(file => matchAll(read(file), /\bmsgCount\(\s*"([^"]+)"/g)));
const getMessageKeys = new Set(jsFiles.flatMap(file => matchAll(read(file), /\bgetMessage\(\s*"([^"]+)"/g)));
const htmlKeys = new Set(htmlFiles.flatMap(file =>
    matchAll(read(file), /\sdata-i18n(?:-title|-aria-label|-placeholder|-alt)?="([^"]+)"/g)));
const manifestKeys = new Set(matchAll(read(path.join(ROOT, 'manifest.json')), /__MSG_(?!@@)([A-Za-z0-9_@]+)__/g));

const locales = fs.readdirSync(LOCALES_DIR).filter(name => fs.statSync(path.join(LOCALES_DIR, name)).isDirectory());
const messagesOf = locale => JSON.parse(read(path.join(LOCALES_DIR, locale, 'messages.json')));
const en = messagesOf('en');

// The English message a key translates: itself, or for a plural form English lacks (_zero, _two,
// _few, _many in languages that have them) the message's _other form
function englishKey(key) {
    const form = key.match(/^(.+)_(?:zero|two|few|many)$/);
    return !(key in en) && form && (form[1] + '_other') in en ? form[1] + '_other' : key;
}

function placeholderNames(entry = {}) {
    return Object.keys(entry.placeholders || {}).map(name => name.toLowerCase()).sort();
}

describe('message keys', () => {
    test('every locale has the extension name: the Chrome Web Store rejects a package without it', () => {
        for (const locale of locales) {
            expect([locale, typeof messagesOf(locale).extName?.message]).toEqual([locale, 'string']);
        }
    });

    test('the scan finds the keys the code and pages use', () => {
        // a broken regex would find none and pass every test below
        expect(msgKeys.size).toBeGreaterThan(40);
        expect(countKeys.size).toBeGreaterThan(10);
        expect(htmlKeys.size).toBeGreaterThan(100);
        expect(manifestKeys).toEqual(new Set(['extName', 'extDescription']));
        expect(msgKeys).toContain('subs_markAllWatched');
        expect(countKeys).toContain('sync_warningQuota');
        expect(htmlKeys).toContain('settings_saveButton');
        expect(htmlKeys).toContain('changelog_whatsNew');
    });

    test('msg() and msgCount() take a literal key everywhere but in the helpers', () => {
        const dynamic = [];
        for (const file of jsFiles) {
            const relative = path.relative(ROOT, file);
            if (relative === 'util.js' || relative === path.join('pages', 'i18n.js')) {
                continue;
            }
            const calls = read(file).match(/\b(?:msg|msgCount|getMessage)\(\s*[^"\s]/g) || [];
            calls.forEach(call => dynamic.push(relative + ': ' + call));
        }
        expect(dynamic).toEqual([]);
    });

    test('every key used is in _locales/en', () => {
        const used = [...msgKeys, ...getMessageKeys, ...htmlKeys, ...manifestKeys];
        expect(used.filter(key => !(key in en))).toEqual([]);
    });

    test('every msgCount() key has its _one and _other forms in English', () => {
        const missing = [...countKeys].flatMap(key => [key + '_one', key + '_other']).filter(key => !(key in en));
        expect(missing).toEqual([]);
    });

    test('a translation may add plural forms English lacks, of plural messages only', () => {
        expect(englishKey('settings_toastExported_few')).toBe('settings_toastExported_other');
        expect(englishKey('settings_toastExported_one')).toBe('settings_toastExported_one');
        expect(englishKey('settings_saveButton_few')).toBe('settings_saveButton_few');
    });

    test('every English message is used', () => {
        const used = new Set([...msgKeys, ...getMessageKeys, ...htmlKeys, ...manifestKeys,
            ...[...countKeys].flatMap(key => [key + '_one', key + '_other'])]);
        expect(Object.keys(en).filter(key => !used.has(key))).toEqual([]);
    });
});

describe.each(locales)('_locales/%s/messages.json', (locale) => {
    let messages;

    test('is valid JSON with a message for every key', () => {
        messages = messagesOf(locale);
        for (const [key, entry] of Object.entries(messages)) {
            expect(typeof entry.message).toBe('string');
            expect(key).toMatch(/^[A-Za-z0-9_@]+$/);
        }
    });

    test('has no key English lacks', () => {
        messages = messagesOf(locale);
        expect(Object.keys(messages).filter(key => !(englishKey(key) in en))).toEqual([]);
    });

    test('declares the same placeholders as English', () => {
        messages = messagesOf(locale);
        // the same names standing for the same substitutions ($1, $2, …)
        const contents = entry => Object.entries(entry.placeholders || {})
            .map(([name, placeholder]) => name.toLowerCase() + '=' + placeholder.content).sort().join();
        const differing = Object.keys(messages)
            .filter(key => englishKey(key) in en && contents(messages[key]) !== contents(en[englishKey(key)]));
        expect(differing).toEqual([]);
        for (const key of Object.keys(messages)) {
            // and uses no placeholder it doesn't declare
            const declared = placeholderNames(messages[key]);
            const usedNames = matchAll(messages[key].message, /\$([A-Za-z0-9_@]+)\$/g).map(name => name.toLowerCase());
            expect({ key, undeclared: usedNames.filter(name => !declared.includes(name)) }).toEqual({ key, undeclared: [] });
        }
    });

    test('uses every placeholder English uses (a plural form may leave out the count)', () => {
        messages = messagesOf(locale);
        const used = text => [...new Set(matchAll(text, /\$([A-Za-z0-9_@]+)\$/g).map(name => name.toLowerCase()))].sort().join();
        const isPluralForm = key => /_(?:zero|one|two|few|many|other)$/.test(key);
        const differing = Object.keys(messages)
            .filter(key => key in en && !isPluralForm(key))
            .filter(key => used(messages[key].message) !== used(en[key].message));
        expect(differing).toEqual([]);
    });

    test('names its own language in the locale message', () => {
        messages = messagesOf(locale);
        expect(messages.locale.message).toBe(locale.replace('_', '-'));
        expect(Intl.getCanonicalLocales(messages.locale.message)).toHaveLength(1);
    });
});

test('every English message has a description for translators', () => {
    expect(Object.keys(en).filter(key => !en[key].description)).toEqual([]);
});

describe('the pages in English read as their HTML', () => {
    const normalize = text => text.replace(/\s+/g, ' ').trim();
    const i18n = createI18nMock('en');

    test.each(htmlFiles.map(file => path.relative(ROOT, file)))('%s', (file) => {
        const doc = new DOMParser().parseFromString(read(path.join(ROOT, file)), 'text/html');
        for (const elem of doc.querySelectorAll('[data-i18n]')) {
            const key = elem.getAttribute('data-i18n');
            const children = [...elem.children];
            // child elements stand for the placeholders, in order
            expect({ key, placeholders: placeholderNames(en[key]).length }).toEqual({ key, placeholders: children.length });
            const text = i18n.getMessage(key, children.map(child => child.textContent));
            expect(normalize(text)).toBe(normalize(elem.textContent));
        }
        for (const attribute of ['title', 'aria-label', 'placeholder', 'alt']) {
            for (const elem of doc.querySelectorAll(`[data-i18n-${attribute}]`)) {
                expect(i18n.getMessage(elem.getAttribute(`data-i18n-${attribute}`))).toBe(elem.getAttribute(attribute));
            }
        }
    });
});

describe('msg / msgCount / formatNumber / formatList (util.js)', () => {
    function useLocale(locale) {
        global.browser.i18n = createI18nMock(locale);
        global.chrome = global.browser;
        global.msg = undefined;
        loadUtil();
    }

    test('msg fills placeholders and falls back to the key for a missing message', () => {
        useLocale('en');
        expect(msg('settings_exceptionsRemoveLabel', ['@linustechtips'])).toBe('Remove @linustechtips');
        expect(msg('settings_titlePatternsLineError', [2, 'it matches every title']))
            .toBe('Line 2 is not a valid pattern and is skipped (it matches every title)');
        expect(msg('no_such_message')).toBe('no_such_message');
    });

    test('English: one and other, numbers with a comma', () => {
        useLocale('en');
        expect(uiLocale()).toBe('en');
        expect(msgCount('settings_toastExported', 1)).toBe('Exported 1 video');
        expect(msgCount('settings_toastExported', 0)).toBe('Exported 0 videos');
        expect(msgCount('settings_toastExported', 1234)).toBe('Exported 1,234 videos');
        expect(msgCount('settings_toastImportedPartly', 1234, ['1,000'])).toBe('Imported 1,234 videos (1,000 synced)');
        expect(formatNumber(1234)).toBe('1,234');
        expect(formatNumber(12.34, { minimumFractionDigits: 1, maximumFractionDigits: 1 })).toBe('12.3');
    });

    test('German: one and other, numbers with a dot', () => {
        useLocale('de');
        expect(uiLocale()).toBe('de');
        expect(msgCount('settings_toastExported', 1)).toBe('1 Video exportiert');
        expect(msgCount('settings_toastExported', 1234)).toBe('1.234 Videos exportiert');
        expect(formatNumber(1234)).toBe('1.234');
        expect(formatNumber(12.34, { minimumFractionDigits: 1, maximumFractionDigits: 1 })).toBe('12,3');
        expect(msg('settings_syncUsage', [formatNumber(1.5, { minimumFractionDigits: 1 })])).toBe('1,5 KB / 100 KB');
    });

    test('a language without a translation gets English text, plurals and numbers', () => {
        // the browser falls back to English messages, "locale" among them
        useLocale('en');
        global.browser.i18n.getUILanguage.mockReturnValue('pl');
        expect(uiLocale()).toBe('en');
        expect(msgCount('settings_toastExported', 2)).toBe('Exported 2 videos');
    });

    test('a form the translation lacks falls back to _other', () => {
        useLocale('en');
        const getMessage = global.browser.i18n.getMessage.getMockImplementation();
        global.browser.i18n.getMessage.mockImplementation((key, subs) =>
            key === 'settings_toastExported_one' ? '' : getMessage(key, subs));
        expect(msgCount('settings_toastExported', 1)).toBe('Exported 1 videos');
    });

    test('a plural form beyond one and other (Polish "few") is used when it exists', () => {
        useLocale('en');
        global.browser.i18n.getMessage.mockImplementation((key, subs) => ({
            locale: 'pl',
            things_one: '$1 rzecz',
            things_few: '$1 rzeczy',
            things_many: '$1 rzeczy (many)',
            things_other: '$1 (other)',
        }[key] || '').replace('$1', subs ? subs[0] : ''));
        expect(msgCount('things', 1)).toBe('1 rzecz');
        expect(msgCount('things', 3)).toBe('3 rzeczy');
        expect(msgCount('things', 5)).toBe('5 rzeczy (many)');
        expect(msgCount('things', 1.5)).toBe('1,5 (other)');
    });

    test('lists: English without the comma before "and", German with "und"', () => {
        useLocale('en');
        expect(formatList(['premieres', 'live streams', 'members-only videos'])).toBe('premieres, live streams and members-only videos');
        useLocale('de');
        expect(formatList(['Premieren', 'Livestreams', 'Videos nur für Mitglieder'])).toBe('Premieren, Livestreams und Videos nur für Mitglieder');
    });
});

describe('extension pages', () => {
    // Text the HTML shows itself must come from the messages: data-i18n (or the popup's data-text,
    // filled from POPUP_STRINGS), or sit under an element in <body> with lang (the English release notes)
    test.each(htmlFiles.map(file => path.relative(ROOT, file)))('%s has no text outside the messages', file => {
        const doc = new DOMParser().parseFromString(fs.readFileSync(path.join(ROOT, file), 'utf8'), 'text/html');
        const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        const untranslated = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const text = node.textContent.trim();
            if (text && !/^[\d.…]+$/.test(text) && !node.parentElement.closest('[data-i18n], [data-text], body [lang]')) {
                untranslated.push(text);
            }
        }
        expect(untranslated).toEqual([]);
    });
});
