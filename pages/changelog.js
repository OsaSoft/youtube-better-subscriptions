// The changelog page's "Show changelog on update" switch (#321): the setting of the same name in
// Settings → General, which showChangelog() in background.js reads from storage.sync. This page has
// no Save button, so a flip is saved at once.
//
// Settings are one object, in storage.sync (where the background reads it) and in storage.local (the
// content scripts' cache): the switch changes its own key in it and keeps all the others.

// SETTINGS_KEY and SETTINGS_LOCAL_KEY in common.js, which this page doesn't load
const CHANGELOG_SETTINGS_KEY = "settings";
const CHANGELOG_SETTINGS_LOCAL_KEY = "settings_cache";
const CHANGELOG_AUTO_OPEN_KEY = "settings.changelog.auto.open";
// SETTINGS_SAVE_LOCK in pages/settings/settings.js: one read-modify-write of the settings at a time
const CHANGELOG_SETTINGS_LOCK = "ybs-settings-save";
// how long the confirmation stays
const CHANGELOG_STATUS_MS = 4000;

function changelogStorage() {
    let api = typeof browser !== "undefined" ? browser : (typeof chrome !== "undefined" ? chrome : null);
    return api && api.storage ? api.storage : null;
}

function isSettingsObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The settings as stored: sync's, else the local copy, else none yet (a fresh install, when this page
// opens before anything was saved)
function storedSettings(syncItems, localItems) {
    let sync = syncItems && syncItems[CHANGELOG_SETTINGS_KEY];
    if (isSettingsObject(sync)) {
        return sync;
    }
    let local = localItems && localItems[CHANGELOG_SETTINGS_LOCAL_KEY];
    return isSettingsObject(local) ? local : {};
}

// on unless turned off, as in showChangelog()
function isAutoOpen(settings) {
    let value = settings[CHANGELOG_AUTO_OPEN_KEY];
    return typeof value === "boolean" ? value : true;
}

function withAutoOpen(settings, value) {
    return {...settings, [CHANGELOG_AUTO_OPEN_KEY]: value};
}

// A failed read rejects: it must not pass for "nothing stored", or the save would wipe the settings
async function readStoredSettings(storage) {
    let [syncItems, localItems] = await Promise.all([
        storage.sync.get(CHANGELOG_SETTINGS_KEY),
        storage.local.get(CHANGELOG_SETTINGS_LOCAL_KEY),
    ]);
    return storedSettings(syncItems, localItems);
}

// Read again at each flip, so a change saved in Settings since this page opened stays. Sync first: it
// is what the background reads, so its failure is the save's; the local copy only caches it.
async function writeAutoOpen(storage, value) {
    let settings = withAutoOpen(await readStoredSettings(storage), value);
    await storage.sync.set({[CHANGELOG_SETTINGS_KEY]: settings});
    try {
        await storage.local.set({[CHANGELOG_SETTINGS_LOCAL_KEY]: settings});
    } catch (e) {
        logError(e);
    }
    return settings;
}

// one at a time with the settings page's Save, where the browser has the Web Locks API
function saveAutoOpen(storage, value) {
    if (typeof navigator !== "undefined" && navigator.locks && typeof navigator.locks.request === "function") {
        return navigator.locks.request(CHANGELOG_SETTINGS_LOCK, () => writeAutoOpen(storage, value));
    }
    return writeAutoOpen(storage, value);
}

let changelogStatusTimer = null;

function showAutoOpenStatus(text, type) {
    let status = document.getElementById("changelog-auto-open-status");
    status.textContent = text;
    status.className = "changelog-setting__status changelog-setting__status--" + type;
    clearTimeout(changelogStatusTimer);
    changelogStatusTimer = setTimeout(() => {
        status.textContent = "";
    }, CHANGELOG_STATUS_MS);
}

function setUpAutoOpenSwitch() {
    let toggle = document.getElementById("changelog-auto-open");
    let storage = changelogStorage();
    if (!toggle || !storage) {
        return Promise.resolve(); // not opened as an extension page: the switch stays disabled
    }

    let saving = false;
    toggle.addEventListener("change", async () => {
        let value = toggle.checked;
        saving = true;
        toggle.disabled = true;
        try {
            await saveAutoOpen(storage, value);
            showAutoOpenStatus(msg("settings_toastSaved"), "success");
        } catch (e) {
            logError(e);
            toggle.checked = !value;
            showAutoOpenStatus(msg("settings_toastSyncFailed"), "error");
        }
        saving = false;
        toggle.disabled = false;
    });

    // turned on or off in Settings while this page is open
    if (storage.onChanged) {
        storage.onChanged.addListener((changes, areaName) => {
            let change = changes[CHANGELOG_SETTINGS_KEY];
            if (areaName === "sync" && change && !saving && !toggle.disabled) {
                toggle.checked = isAutoOpen(isSettingsObject(change.newValue) ? change.newValue : {});
            }
        });
    }

    // disabled in the HTML until the stored value is in; it stays so if that can't be read
    return readStoredSettings(storage).then(settings => {
        toggle.checked = isAutoOpen(settings);
        toggle.disabled = false;
    }, e => {
        logError(e);
        showAutoOpenStatus(msg("settings_toastSyncFailed"), "error");
    });
}

// settled once the switch shows the stored value
const changelogSwitchReady = setUpAutoOpenSwitch();
