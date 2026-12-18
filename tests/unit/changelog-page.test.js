/**
 * The changelog page's "Show changelog on update" switch (#321): it shows the stored setting and
 * saves a flip at once into both settings stores, keeping every other setting.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { SETTINGS_KEY, SETTINGS_LOCAL_KEY } = require('../setup');

const root = path.join(__dirname, '../..');
const AUTO_OPEN = 'settings.changelog.auto.open';

function loadChangelogPage() {
    const html = fs.readFileSync(path.join(root, 'pages/changelog.html'), 'utf8');
    document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
    const context = { console, document, window, Promise, Object, Array, JSON, setTimeout, clearTimeout,
        browser: global.browser };
    vm.createContext(context);
    for (const file of ['util.js', 'pages/changelog.js']) {
        vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
    }
    return context;
}

// the page reads the stored value when it loads: wait for that
async function openPage() {
    const page = loadChangelogPage();
    await vm.runInContext('changelogSwitchReady', page);
    return page;
}

const toggle = () => document.getElementById('changelog-auto-open');
const status = () => document.getElementById('changelog-auto-open-status');

async function flip() {
    toggle().click();
    // the save is a few awaited storage calls
    for (let i = 0; i < 10; i++) {
        await Promise.resolve();
    }
}

describe('changelog page settings switch', () => {
    test('uses the same storage keys as common.js', () => {
        const page = loadChangelogPage();
        expect(vm.runInContext('CHANGELOG_SETTINGS_KEY', page)).toBe(SETTINGS_KEY);
        expect(vm.runInContext('CHANGELOG_SETTINGS_LOCAL_KEY', page)).toBe(SETTINGS_LOCAL_KEY);
    });

    describe('storedSettings', () => {
        let page;
        beforeEach(() => {
            page = loadChangelogPage();
        });

        test('prefers sync, then the local copy, then nothing stored', () => {
            expect(page.storedSettings({ [SETTINGS_KEY]: { a: 1 } }, { [SETTINGS_LOCAL_KEY]: { b: 2 } })).toEqual({ a: 1 });
            expect(page.storedSettings({}, { [SETTINGS_LOCAL_KEY]: { b: 2 } })).toEqual({ b: 2 });
            expect(page.storedSettings({}, {})).toEqual({});
            expect(page.storedSettings({ [SETTINGS_KEY]: 'junk' }, { [SETTINGS_LOCAL_KEY]: [1] })).toEqual({});
        });

        test('auto-open is on unless turned off', () => {
            expect(page.isAutoOpen({})).toBe(true);
            expect(page.isAutoOpen({ [AUTO_OPEN]: true })).toBe(true);
            expect(page.isAutoOpen({ [AUTO_OPEN]: false })).toBe(false);
        });

        test('withAutoOpen changes only its key', () => {
            const settings = { 'settings.hide.shorts': true };
            expect(page.withAutoOpen(settings, false)).toEqual({ 'settings.hide.shorts': true, [AUTO_OPEN]: false });
            expect(settings).toEqual({ 'settings.hide.shorts': true });
        });
    });

    test('is disabled until the stored value is read', () => {
        loadChangelogPage();
        expect(toggle().disabled).toBe(true);
    });

    test('is on for a user who never changed it', async () => {
        await openPage();
        expect(toggle().disabled).toBe(false);
        expect(toggle().checked).toBe(true);
    });

    test('is off for a user who turned it off in Settings', async () => {
        browser._setSyncStore({ [SETTINGS_KEY]: { [AUTO_OPEN]: false } });
        await openPage();
        expect(toggle().checked).toBe(false);
    });

    test('turning it off keeps the other settings, in sync and in the local copy, and confirms', async () => {
        const others = { 'settings.hide.shorts': true, 'settings.ui.language': 'de', 'settings.log.level': 4 };
        browser._setSyncStore({ [SETTINGS_KEY]: others });
        browser._setLocalStore({ [SETTINGS_LOCAL_KEY]: others });
        await openPage();

        await flip();

        const expected = { ...others, [AUTO_OPEN]: false };
        expect(browser._getSyncStore()[SETTINGS_KEY]).toEqual(expected);
        expect(browser._getLocalStore()[SETTINGS_LOCAL_KEY]).toEqual(expected);
        expect(toggle().checked).toBe(false);
        expect(toggle().disabled).toBe(false);
        expect(status().textContent).toBe('Settings saved successfully');
    });

    test('works on a fresh install with nothing stored, and turns back on', async () => {
        await openPage();

        await flip();
        expect(browser._getSyncStore()[SETTINGS_KEY]).toEqual({ [AUTO_OPEN]: false });
        expect(browser._getLocalStore()[SETTINGS_LOCAL_KEY]).toEqual({ [AUTO_OPEN]: false });

        await flip();
        expect(browser._getSyncStore()[SETTINGS_KEY]).toEqual({ [AUTO_OPEN]: true });
        expect(toggle().checked).toBe(true);
    });

    test('with only the local copy stored, keeps its settings', async () => {
        browser._setLocalStore({ [SETTINGS_LOCAL_KEY]: { 'settings.hide.lives': true } });
        await openPage();

        await flip();

        expect(browser._getSyncStore()[SETTINGS_KEY]).toEqual({ 'settings.hide.lives': true, [AUTO_OPEN]: false });
    });

    test('keeps a change saved in Settings after the page opened', async () => {
        await openPage();
        browser._setSyncStore({ [SETTINGS_KEY]: { 'settings.hide.premieres': true } });

        await flip();

        expect(browser._getSyncStore()[SETTINGS_KEY]).toEqual({ 'settings.hide.premieres': true, [AUTO_OPEN]: false });
    });

    test('a failed sync write shows the failure and puts the switch back', async () => {
        await openPage();
        browser.storage.sync.set.mockImplementationOnce(() => Promise.reject(new Error('quota')));

        await flip();

        expect(toggle().checked).toBe(true);
        expect(toggle().disabled).toBe(false);
        expect(status().textContent).toBe('Failed to sync settings');
        expect(browser._getLocalStore()[SETTINGS_LOCAL_KEY]).toBeUndefined();
    });

    test('a failed write of the local copy still counts as saved: sync has it', async () => {
        await openPage();
        browser.storage.local.set.mockImplementationOnce(() => Promise.reject(new Error('local')));

        await flip();

        expect(browser._getSyncStore()[SETTINGS_KEY]).toEqual({ [AUTO_OPEN]: false });
        expect(toggle().checked).toBe(false);
        expect(status().textContent).toBe('Settings saved successfully');
    });

    test('a failed first read keeps the switch disabled and says so', async () => {
        browser.storage.sync.get.mockImplementationOnce(() => Promise.reject(new Error('unavailable')));
        await openPage();

        expect(toggle().disabled).toBe(true);
        expect(status().textContent).toBe('Failed to sync settings');
    });

    test('a failed read writes nothing', async () => {
        browser._setSyncStore({ [SETTINGS_KEY]: { 'settings.hide.shorts': true } });
        await openPage();
        browser.storage.sync.get.mockImplementationOnce(() => Promise.reject(new Error('unavailable')));

        await flip();

        expect(browser.storage.sync.set).not.toHaveBeenCalled();
        expect(browser._getSyncStore()[SETTINGS_KEY]).toEqual({ 'settings.hide.shorts': true });
        expect(toggle().checked).toBe(true);
    });

    test('follows a change made in Settings while the page is open', async () => {
        await openPage();
        browser._triggerStorageChange({ [SETTINGS_KEY]: { newValue: { [AUTO_OPEN]: false } } }, 'sync');
        expect(toggle().checked).toBe(false);
    });
});
