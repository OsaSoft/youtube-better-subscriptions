let settings = {...DEFAULT_SETTINGS};
let settingsLoadedCallbacks = [];
let settingsLoaded = false;
// settings are in and being applied (the language may still be loading)
let settingsLoadStarted = false;
// Called with (oldSettings, newSettings, {initial, changedKeys}) once a change of the saved settings
// was applied, whether saved here, in another tab or on another device; only when a setting this
// version knows changed. initial: the load-time answer of sync storage (or a change that came before
// it) replacing the cached settings, rather than a later edit.
let settingsChangedCallbacks = [];
// how long to wait for the messages of the language chosen in settings
const UI_LANGUAGE_TIMEOUT_MS = 2000;
// how long the load-time read of sync storage may take before the cache (or the defaults) decide
const SETTINGS_SYNC_TIMEOUT_MS = 2000;
// counts applyUiLanguage() calls, so an older one answered late doesn't replace a newer language
let uiLanguageRequest = 0;
// The settings as saved (migrated), keys of newer versions included: what the cache must hold
let storedSettings = null;
// bumped by every change of the saved settings: the load-time read is older than any of them
let settingsChangeCount = 0;
// and by the settings being removed from sync: the load-time read may still hold them
let settingsRemovalCount = 0;
// changes applied to `settings` whose callbacks are still to run (they wait for a new language)
let pendingSettingsDeliveries = 0;
let settingsSyncSettled = false;
let resolveSettingsReady;
// Resolves once sync storage answered the load-time read, failed, or SETTINGS_SYNC_TIMEOUT_MS passed
// (then the cache or the defaults decide): for what must not act on a stale cache, e.g. storing a
// video as watched automatically
const settingsReady = new Promise(resolve => {
    resolveSettingsReady = resolve;
});
// changes are applied in order, and not before the settings loaded callbacks have run
let settingsDelivery = new Promise(resolve => settingsLoadedCallbacks.push(resolve));

// Migrate old boolean log settings to new level system. In memory and in the cache only: sync storage
// keeps the old keys until the settings page's next Save, which writes the settings migrated (a write
// from here could put a snapshot read earlier over a newer save).
function migrateSettings(loadedSettings) {
    if (!loadedSettings) return loadedSettings;

    // Migrate old boolean log settings to new level system
    if (typeof loadedSettings["settings.log.enabled"] === "boolean") {
        if (loadedSettings["settings.log.debug"]) {
            loadedSettings["settings.log.level"] = 4; // DEBUG
        } else if (loadedSettings["settings.log.enabled"]) {
            loadedSettings["settings.log.level"] = 3; // INFO
        } else {
            loadedSettings["settings.log.level"] = 1; // ERROR (minimum)
        }
        delete loadedSettings["settings.log.enabled"];
        delete loadedSettings["settings.log.debug"];
    }

    return loadedSettings;
}

// The settings this version knows whose value differs
function changedSettingKeys(oldSettings, newSettings) {
    return Object.keys(DEFAULT_SETTINGS).filter(key => oldSettings[key] !== newSettings[key]);
}

function isSettingsObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Helper to show notification when settings updated from sync
function showSettingsUpdatedNotification() {
    // Create a subtle banner that auto-dismisses
    let banner = document.createElement("div");
    banner.className = PREFIX + "settings-updated-banner";
    banner.textContent = msg("subs_settingsSyncedBanner");
    banner.style.cssText = `
        position: fixed; top: 60px; right: 20px; z-index: 9999;
        background: #065fd4; color: white; padding: 8px 16px;
        border-radius: 4px; font-size: 13px; opacity: 0;
        transition: opacity 0.3s;
    `;
    const target = document.body || document.documentElement;
    if (!target) return;
    target.appendChild(banner);
    requestAnimationFrame(() => banner.style.opacity = "1");
    setTimeout(() => {
        banner.style.opacity = "0";
        setTimeout(() => banner.remove(), 300);
    }, 3000);
}

// Main loading logic
// The language chosen in settings (#309) is loaded before anything shows text. With the browser's
// language there's nothing to wait for and done() runs at once; otherwise it runs once the messages
// are in, or without them (browser's language) if they can't be had.
function applyUiLanguage(done) {
    // the extension's own pages load the language themselves, before their first paint (util.js)
    if (isExtensionPage()) {
        done();
        return;
    }
    let language = settings["settings.ui.language"];
    let request = ++uiLanguageRequest;
    if (!isUiLanguage(language)) {
        setUiCatalogs(null);
        done();
        return;
    }
    let finished = false;
    let timeout = setTimeout(() => finish(null), UI_LANGUAGE_TIMEOUT_MS);
    let finish = catalogs => {
        if (finished) {
            return;
        }
        finished = true;
        clearTimeout(timeout);
        // a later call (the setting changed meanwhile) decides the language
        if (request === uiLanguageRequest) {
            setUiCatalogs(language, catalogs);
        }
        done();
    };
    try {
        Promise.resolve(brwsr.runtime.sendMessage({action: "getUiCatalogs", language}))
            .then(finish, () => finish(null));
    } catch (e) {
        finish(null);
    }
}

function settingsLoadedNow() {
    settingsLoaded = true;
    for (let callback of settingsLoadedCallbacks) {
        callback();
    }
}

function markSettingsSyncSettled() {
    if (!settingsSyncSettled) {
        settingsSyncSettled = true;
        resolveSettingsReady();
    }
}

function startWithSettings() {
    settingsLoadStarted = true;
    applyUiLanguage(settingsLoadedNow);
}

function cacheSettings(stored) {
    brwsr.storage.local.set({[SETTINGS_LOCAL_KEY]: stored}, () => {
        if (brwsr.runtime.lastError) {
            log("Could not cache the settings: " + brwsr.runtime.lastError.message);
        }
    });
}

// The one way the saved settings are applied once loading started: the load-time answer of sync
// storage and every change saved since. Keys of newer versions are kept (and cached) but notify nobody.
// Returns whether there were settings to apply.
function applyStoredSettings(stored, initial) {
    if (!isSettingsObject(stored)) {
        return false; // nothing in sync storage (or removed): the settings in use stay
    }
    let migrated = migrateSettings({...stored});
    if (JSON.stringify(migrated) !== JSON.stringify(storedSettings)) {
        storedSettings = migrated;
        cacheSettings(migrated);
    }
    let oldSettings = settings;
    settings = {...DEFAULT_SETTINGS, ...migrated};
    if (!settingsLoadStarted) {
        return true; // nothing has used the settings yet
    }
    let changedKeys = changedSettingKeys(oldSettings, settings);
    if (changedKeys.length > 0) {
        deliverSettingsChange(oldSettings, settings, {initial, changedKeys});
    }
    return true;
}

function deliverSettingsChange(oldSettings, newSettings, details) {
    pendingSettingsDeliveries++;
    settingsDelivery = settingsDelivery.then(() => new Promise(resolve => {
        let notify = () => {
            pendingSettingsDeliveries--;
            for (let callback of settingsChangedCallbacks) {
                try {
                    callback(oldSettings, newSettings, details);
                } catch (e) {
                    logError(e);
                }
            }
            resolve();
        };
        // the new language's messages first, so what the callbacks build is in it
        if (details.changedKeys.includes("settings.ui.language")) {
            applyUiLanguage(notify);
        } else {
            notify();
        }
    }));
}

// Changes saved while a page is open: on the settings page, in another tab, on another device
brwsr.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync" || !(SETTINGS_KEY in changes)) {
        return;
    }
    try {
        // not when the settings were removed from sync: the cache, still to be read maybe, stays in use
        if (applyStoredSettings(changes[SETTINGS_KEY].newValue, !settingsSyncSettled)) {
            settingsChangeCount++;
            // the newest saved settings: nothing older can come
            markSettingsSyncSettled();
        } else {
            settingsRemovalCount++;
        }
    } catch (e) {
        logError(e);
    }
});

// The cached settings, or undefined when there are none or they can't be read
function readSettingsCache() {
    return new Promise(resolve => {
        try {
            brwsr.storage.local.get(SETTINGS_LOCAL_KEY, items => {
                if (brwsr.runtime.lastError || !items) {
                    log("Settings cache not readable: " + (brwsr.runtime.lastError ? brwsr.runtime.lastError.message : "no data"));
                    resolve(undefined);
                    return;
                }
                resolve(isSettingsObject(items[SETTINGS_LOCAL_KEY]) ? items[SETTINGS_LOCAL_KEY] : undefined);
            });
        } catch (e) {
            resolve(undefined);
        }
    });
}

// The saved settings: answer(stored) with the settings object or undefined, or answer(undefined, error)
function readSyncSettings(answer) {
    try {
        brwsr.storage.sync.get(SETTINGS_KEY, items => {
            if (brwsr.runtime.lastError || !items) {
                answer(undefined, brwsr.runtime.lastError ? brwsr.runtime.lastError.message : "no data");
                return;
            }
            answer(items[SETTINGS_KEY]);
        });
    } catch (e) {
        answer(undefined, e.message);
    }
}

// Main loading logic: start from the cache (fast), then apply what sync storage holds; without a
// cache (first install, or it can't be read) wait for sync, for SETTINGS_SYNC_TIMEOUT_MS at most
async function loadSettings() {
    const localSettings = await readSettingsCache();

    if (settingsChangeCount > 0) {
        // the saved settings changed while the cache was read: those are newer than either
        startWithSettings();
        return;
    }

    let changesBeforeRead = settingsChangeCount;
    let removalsBeforeRead = settingsRemovalCount;
    setTimeout(() => {
        if (!settingsLoadStarted) {
            log("Sync timeout, using defaults");
            startWithSettings();
        }
        markSettingsSyncSettled();
    }, SETTINGS_SYNC_TIMEOUT_MS);

    if (localSettings) {
        // Have cached settings - start immediately
        log("Settings loaded from local cache");
        const migratedLocal = migrateSettings({...localSettings});
        storedSettings = migratedLocal;
        settings = {...DEFAULT_SETTINGS, ...migratedLocal};
        // If migrated, update local cache
        if (localSettings["settings.log.enabled"] !== undefined) {
            cacheSettings(migratedLocal);
        }
        startWithSettings();
    } else {
        log("No local cache, waiting for sync...");
    }

    readSyncSettings((syncSettings, error) => {
        try {
            if (error) {
                log("Sync storage error: " + error);
            } else if (settingsChangeCount !== changesBeforeRead || settingsRemovalCount !== removalsBeforeRead) {
                // a change saved after this read was applied already: this answer is older
                log("Sync answer superseded by a newer change");
            } else if (settingsLoadStarted) {
                // the cache (or, after the timeout, the defaults) is in use: apply what is saved
                applyStoredSettings(syncSettings, true);
            } else {
                log("Settings loaded from sync");
                if (isSettingsObject(syncSettings)) {
                    storedSettings = migrateSettings({...syncSettings});
                    settings = {...DEFAULT_SETTINGS, ...storedSettings};
                    // Cache to local for next time
                    cacheSettings(storedSettings);
                }
            }
        } catch (e) {
            logError(e);
        }
        if (!settingsLoadStarted) {
            // nothing usable from sync: the defaults
            startWithSettings();
        }
        markSettingsSyncSettled();
    });
}

loadSettings();
