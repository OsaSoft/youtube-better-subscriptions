/**
 * Tests for settingsLoader.js
 * Settings loading, migration, and callback system
 */

const vm = require('vm');
const { loadUtil, loadSettingsLoader } = require('../helpers/load-source');

describe('settingsLoader.js', () => {
    beforeEach(() => {
        loadUtil();
    });

    describe('migrateSettings', () => {
        beforeEach(() => {
            loadSettingsLoader(false);
        });

        test('returns null/undefined input unchanged', () => {
            expect(migrateSettings(null)).toBeNull();
            expect(migrateSettings(undefined)).toBeUndefined();
        });

        test('migrates log.enabled=false, log.debug=false to level 1 (ERROR)', () => {
            const oldSettings = {
                "settings.log.enabled": false,
                "settings.log.debug": false,
                "settings.hide.watched.label": true
            };

            const migrated = migrateSettings(oldSettings);

            expect(migrated["settings.log.level"]).toBe(1);
            expect(migrated["settings.log.enabled"]).toBeUndefined();
            expect(migrated["settings.log.debug"]).toBeUndefined();
            expect(migrated["settings.hide.watched.label"]).toBe(true);
        });

        test('migrates log.enabled=true, log.debug=false to level 3 (INFO)', () => {
            const oldSettings = {
                "settings.log.enabled": true,
                "settings.log.debug": false
            };

            const migrated = migrateSettings(oldSettings);

            expect(migrated["settings.log.level"]).toBe(3);
        });

        test('migrates log.enabled=true, log.debug=true to level 4 (DEBUG)', () => {
            const oldSettings = {
                "settings.log.enabled": true,
                "settings.log.debug": true
            };

            const migrated = migrateSettings(oldSettings);

            expect(migrated["settings.log.level"]).toBe(4);
        });

        test('does not modify settings without old log format', () => {
            const newSettings = {
                "settings.log.level": 2,
                "settings.hide.watched.label": true
            };

            const result = migrateSettings({ ...newSettings });

            expect(result["settings.log.level"]).toBe(2);
            expect(result["settings.log.enabled"]).toBeUndefined();
        });
    });

    describe('changedSettingKeys', () => {
        beforeEach(() => {
            loadSettingsLoader(false);
        });

        test('is empty when settings are identical', () => {
            expect(changedSettingKeys({ ...DEFAULT_SETTINGS }, { ...DEFAULT_SETTINGS })).toEqual([]);
        });

        test('names the settings whose value differs', () => {
            const newSettings = {
                ...DEFAULT_SETTINGS,
                "settings.hide.watched.label": !DEFAULT_SETTINGS["settings.hide.watched.label"],
                "settings.log.level": 3,
            };

            expect(changedSettingKeys({ ...DEFAULT_SETTINGS }, newSettings)).toEqual(["settings.hide.watched.label", "settings.log.level"]);
        });

        // a newer version's setting changes nothing this version does (it was "changed" before)
        test('ignores keys this version does not know', () => {
            expect(changedSettingKeys({ ...DEFAULT_SETTINGS }, { ...DEFAULT_SETTINGS, "settings.new.feature": true })).toEqual([]);
        });
    });

    describe('showSettingsUpdatedNotification', () => {
        beforeEach(() => {
            loadSettingsLoader(false);
            jest.useFakeTimers();
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        test('creates and shows notification banner', () => {
            showSettingsUpdatedNotification();

            const banner = document.querySelector('.' + PREFIX + 'settings-updated-banner');
            expect(banner).not.toBeNull();
            expect(banner.textContent).toContain('Settings synced');
        });
    });

    describe('loadSettings', () => {
        let ctx;
        let loaded;
        let changed;

        // settings and the callback lists are top-level lets: reach them inside the context
        function load() {
            ctx = loadSettingsLoader(false);
            loaded = jest.fn();
            changed = jest.fn();
            ctx.__loaded = loaded;
            ctx.__changed = changed;
            vm.runInContext('settingsLoadedCallbacks.push(__loaded); settingsChangedCallbacks.push(__changed)', ctx);
            return ctx.loadSettings();
        }
        const flush = () => new Promise(resolve => setTimeout(resolve, 0));

        const loadedSettings = () => vm.runInContext('settings', ctx);
        const banner = () => document.querySelector('.' + PREFIX + 'settings-updated-banner');

        test('starts from the local cache, filled up with defaults', async () => {
            browser._setLocalStore({ [SETTINGS_LOCAL_KEY]: { "settings.hide.shorts": true } });
            browser._setSyncStore({ [SETTINGS_KEY]: { "settings.hide.shorts": true } });

            await load();
            await flush();

            expect(loadedSettings()).toEqual({ ...DEFAULT_SETTINGS, "settings.hide.shorts": true });
            expect(loaded).toHaveBeenCalledTimes(1);
            expect(vm.runInContext('settingsLoaded', ctx)).toBe(true);
            // same in sync: no banner, nothing to apply
            expect(banner()).toBeNull();
            expect(changed).not.toHaveBeenCalled();
        });

        // the loader no longer shows the banner or rebuilds the feed itself: subs.js does, as a
        // settingsChangedCallbacks listener, only on a feed page that applied something
        test('applies newer sync settings over the cache, caches them and tells the listeners once', async () => {
            browser._setLocalStore({ [SETTINGS_LOCAL_KEY]: { "settings.hide.shorts": true } });
            browser._setSyncStore({ [SETTINGS_KEY]: { "settings.hide.shorts": false, "settings.hide.lives": true } });

            await load();
            await flush();

            expect(loadedSettings()["settings.hide.shorts"]).toBe(false);
            expect(loadedSettings()["settings.hide.lives"]).toBe(true);
            expect(browser._getLocalStore()[SETTINGS_LOCAL_KEY]).toEqual({ "settings.hide.shorts": false, "settings.hide.lives": true });
            expect(changed).toHaveBeenCalledTimes(1);
            const [oldSettings, newSettings, details] = changed.mock.calls[0];
            expect(oldSettings["settings.hide.shorts"]).toBe(true);
            expect(newSettings["settings.hide.lives"]).toBe(true);
            expect(details).toEqual({ initial: true, changedKeys: ["settings.hide.shorts", "settings.hide.lives"] });
            expect(banner()).toBeNull();
            // callbacks ran once, from the cache, before the change
            expect(loaded).toHaveBeenCalledTimes(1);
            expect(loaded.mock.invocationCallOrder[0]).toBeLessThan(changed.mock.invocationCallOrder[0]);
        });

        test('migrates old log settings in the cache', async () => {
            browser._setLocalStore({ [SETTINGS_LOCAL_KEY]: { "settings.log.enabled": true, "settings.log.debug": false } });

            await load();

            expect(loadedSettings()["settings.log.level"]).toBe(3);
            expect(browser._getLocalStore()[SETTINGS_LOCAL_KEY]).toEqual({ "settings.log.level": 3 });
        });

        test('without a cache, uses sync settings and caches them', async () => {
            browser._setSyncStore({ [SETTINGS_KEY]: { "settings.hide.premieres": true } });

            await load();

            expect(loadedSettings()).toEqual({ ...DEFAULT_SETTINGS, "settings.hide.premieres": true });
            expect(browser._getLocalStore()[SETTINGS_LOCAL_KEY]).toEqual({ "settings.hide.premieres": true });
            expect(loaded).toHaveBeenCalledTimes(1);
        });

        test('settings saved before playlist page support (#209) get it turned on', async () => {
            browser._setSyncStore({ [SETTINGS_KEY]: { "settings.hide.watched.support.home": false } });

            await load();

            expect(loadedSettings()["settings.hide.watched.support.playlist"]).toBe(true);
            expect(loadedSettings()["settings.hide.watched.support.home"]).toBe(false);
        });

        test('without a cache or sync settings (first install), uses the defaults', async () => {
            await load();

            expect(loadedSettings()).toEqual(DEFAULT_SETTINGS);
            expect(browser._getLocalStore()[SETTINGS_LOCAL_KEY]).toBeUndefined();
            expect(loaded).toHaveBeenCalledTimes(1);
        });

        test('falls back to the defaults when sync does not answer within 2 s', async () => {
            jest.useFakeTimers();
            browser.storage.sync.get.mockImplementationOnce(() => {});

            await load();
            expect(loaded).not.toHaveBeenCalled();

            jest.advanceTimersByTime(2000);

            expect(loadedSettings()).toEqual(DEFAULT_SETTINGS);
            expect(loaded).toHaveBeenCalledTimes(1);
        });
    });
});
