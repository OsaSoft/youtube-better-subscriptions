log("Initializing settings page...");

document.addEventListener("DOMContentLoaded", setupButtons);
document.addEventListener("DOMContentLoaded", initSettings);
document.addEventListener("DOMContentLoaded", displayVersion);
document.addEventListener("DOMContentLoaded", runSyncDiagnostics);
document.addEventListener("DOMContentLoaded", initChannelExceptions);
document.addEventListener("DOMContentLoaded", initTitlePatterns);

// Serialises the read-modify-write of the settings object with the changelog page's switch
// (CHANGELOG_SETTINGS_LOCK in pages/changelog.js), where the browser has the Web Locks API
const SETTINGS_SAVE_LOCK = "ybs-settings-save";

// What each field held when the form last showed its saved value (a checkbox's state, else the text):
// a field that holds something else has an unsaved edit. null until the form shows the settings.
let shownFields = null;
// The form as Save was pressed, while that save runs: a field changed since is an edit the save
// doesn't cover, even one that went back to what the form showed before
let submittedFields = null;
// a save is in flight: it, not the echo of its write, decides when the page follows the language
let savingSettings = false;
// from a successful save until its "saved" notice could be read: the page follows the language then
let languageFollowTimer = null;

// Track the element that opened the modal for focus restoration
let previouslyFocusedElement = null;

function initSettings() {
    // a change saved in another tab, on another device or on the changelog page
    settingsChangedCallbacks.push(followSavedSettings);
    if (settingsLoaded) {
        hideSpinners();
        showSettings();
        updateSettings();
    } else {
        settingsLoadedCallbacks.push(hideSpinners, showSettings, updateSettings);
    }
}

function settingFields() {
    return document.querySelectorAll("[id^='settings.']");
}

function showFieldValue(elem, value) {
    if (elem.matches('input[type="checkbox"]')) {
        elem.checked = value;
    } else {
        elem.value = value;
    }
}

// What the field holds, as it is: an emptied number field is an edit, though it saves as the default
function heldValue(elem) {
    return elem.matches('input[type="checkbox"]') ? elem.checked : elem.value;
}

// A field's value as saveSettings() stores it
function fieldValue(elem) {
    if (elem.matches('input[type="checkbox"]')) {
        return elem.checked;
    } else if (elem.matches('select')) {
        // numeric selects (log level) store numbers, the others their option value
        return typeof DEFAULT_SETTINGS[elem.id] === "number" ? parseInt(elem.value, 10) : elem.value;
    } else if (elem.matches('input[type="number"]') && typeof DEFAULT_SETTINGS[elem.id] === "number") {
        // numeric settings store numbers; an empty or invalid field keeps the default, and a
        // number under the field's min is raised to it
        let number = Number(elem.value);
        let min = elem.min === "" ? -Infinity : Number(elem.min);
        return elem.value.trim() !== "" && Number.isFinite(number) ? Math.max(number, min) : DEFAULT_SETTINGS[elem.id];
    }
    return elem.value;
}

// Shows a saved value in a field, which then has no unsaved edit
function showSavedValue(elem, value) {
    showFieldValue(elem, value);
    shownFields[elem.id] = heldValue(elem);
    if (submittedFields != null) {
        // the form's doing, not an edit made since Save was pressed
        submittedFields[elem.id] = shownFields[elem.id];
    }
}

// The saved value changed under a field that keeps its edit: what the field would hold if it showed
// that value, without touching the field
function noteSavedValue(elem, value) {
    let probe = elem.cloneNode(true);
    showFieldValue(probe, value);
    shownFields[elem.id] = heldValue(probe);
}

function hasUnsavedEdit(elem) {
    return shownFields != null && elem.id in shownFields && heldValue(elem) !== shownFields[elem.id];
}

function unsavedEdits() {
    let edits = {};
    for (let elem of settingFields()) {
        if (hasUnsavedEdit(elem)) {
            edits[elem.id] = fieldValue(elem);
        }
    }
    return edits;
}

function hasUnsavedEdits() {
    return Object.keys(unsavedEdits()).length > 0;
}

// Shows the settings in the form, every field
function updateSettings() {
    shownFields = {};
    for (let key in settings) {
        let elem = document.getElementById(key);
        if (elem) {
            showSavedValue(elem, settings[key]);
        } else {
            logError({
                "message": "Updating setting #" + key + " returned " + elem,
                "stack": "settings.js:updateSettings",
            });
        }
    }
    // setting a field's value fires no input event
    updateTitlePatternsStatus();
}

// Whether the page may reload into another language: not over unsaved edits, and not while a save
// runs or its notice is up (the save follows the language itself)
function canFollowUiLanguage() {
    return !savingSettings && languageFollowTimer == null && !hasUnsavedEdits();
}

// Brings the form in line with saved settings: a field takes the saved value unless it has an edit
// to keep, an unsaved one or, while a save runs, one made since Save was pressed. saveDone: the save
// has written the edits it was given, so only those made since are kept (a submitted "0" then shows
// the minimum it was saved as).
function showSavedSettings(saved, saveDone = false) {
    for (let elem of settingFields()) {
        if (!(elem.id in saved)) {
            continue;
        }
        let editedSinceSave = submittedFields != null && heldValue(elem) !== submittedFields[elem.id];
        if ((hasUnsavedEdit(elem) && !saveDone) || editedSinceSave) {
            noteSavedValue(elem, saved[elem.id]);
        } else {
            showSavedValue(elem, saved[elem.id]);
        }
    }
    updateTitlePatternsStatus();
}

// The saved settings changed (another tab, another device, the changelog page, or this page's own
// save)
function followSavedSettings(oldSettings, newSettings) {
    if (shownFields == null) {
        return; // the form shows them once it has loaded
    }
    showSavedSettings(newSettings);
    // a new language: the page reloads in it, unless that would lose edits
    if (canFollowUiLanguage()) {
        followUiLanguage(newSettings["settings.ui.language"]);
    }
}

function showSettings() {
    for (let elem of document.querySelectorAll(".settings-list")) {
        elem.classList.remove("hidden");
    }
}

function hideSpinners() {
    for (let elem of document.querySelectorAll(".loading-spinner")) {
        elem.classList.add("hidden");
    }
}

function withSettingsLock(task) {
    if (typeof navigator !== "undefined" && navigator.locks && typeof navigator.locks.request === "function") {
        return navigator.locks.request(SETTINGS_SAVE_LOCK, task);
    }
    return task();
}

// Saves only what was edited here: the saved settings are read again and the unsaved edits laid over
// them, so a setting changed elsewhere (or one this version has no field for) keeps its saved value.
// Sync first: if it fails nothing is saved, the cache included, and the edits stay in the form.
async function saveSettings() {
    if (shownFields == null) {
        log("Settings not loaded yet: nothing saved");
        return;
    }
    if (savingSettings || !checkTitlePatternsFit()) {
        return;
    }

    // the form as Save was pressed: an edit typed while the save runs stays unsaved
    let edits = unsavedEdits();
    let form = {};
    let submitted = {};
    for (let elem of settingFields()) {
        form[elem.id] = fieldValue(elem);
        submitted[elem.id] = heldValue(elem);
    }

    savingSettings = true;
    submittedFields = submitted;
    let saved;
    try {
        saved = await withSettingsLock(async () => {
            let stored = (await storageGetStrict("sync", SETTINGS_KEY))[SETTINGS_KEY];
            let merged;
            if (stored !== null && typeof stored === "object" && !Array.isArray(stored)) {
                // migrated here, not when loading (see migrateSettings)
                merged = {...migrateSettings({...stored}), ...edits};
            } else {
                // nothing in sync yet: the whole form, over what only the cache may hold
                merged = {...(storedSettings || {}), ...form};
            }

            log("Saving values:" + JSON.stringify(merged));
            await storageSetStrict("sync", {[SETTINGS_KEY]: merged});
            // What is saved now: a change from another device may have come in since the write.
            // The form and the cache take that, not this save's older copy.
            let latest = merged;
            let changesSeen = settingsChangeCount;
            try {
                let reread = (await storageGetStrict("sync", SETTINGS_KEY))[SETTINGS_KEY];
                if (reread !== null && typeof reread === "object" && !Array.isArray(reread)) {
                    latest = migrateSettings({...reread});
                }
            } catch (e) {
                logError("Warning: Failed to read the saved settings back: " + e.message);
            }
            // only a cache: the next load repairs it from sync. Not when a change was heard of since
            // the read went out: the loader has cached that one, which may be newer than the answer.
            if (settingsChangeCount === changesSeen) {
                try {
                    await storageSetStrict("local", {[SETTINGS_LOCAL_KEY]: latest});
                } catch (e) {
                    logError("Warning: Failed to cache settings: " + e.message);
                }
            }
            // such a change, also one heard of while the cache was written, is what the form goes by
            return settingsChangeCount === changesSeen || !storedSettings ? latest : storedSettings;
        });
    } catch (e) {
        savingSettings = false;
        submittedFields = null;
        logError("Warning: Failed to save settings: " + e.message);
        showToast(msg("settings_toastSaveFailed", [e.message]), "error");
        return;
    }

    // every field not touched since Save was pressed shows what is saved; an edit typed meanwhile
    // stays, unsaved
    showSavedSettings({...DEFAULT_SETTINGS, ...saved}, true);
    savingSettings = false;
    submittedFields = null;
    showToast(msg("settings_toastSaved"), "success");
    // a new language: the page reloads in it, once "saved" could be read, unless that would lose
    // edits. Not before, e.g. when the echo of the write comes in.
    clearTimeout(languageFollowTimer);
    let changesAtSave = settingsChangeCount;
    languageFollowTimer = setTimeout(() => {
        languageFollowTimer = null;
        if (canFollowUiLanguage()) {
            // what was saved, or what is saved by now if a later change was heard of
            followUiLanguage((settingsChangeCount === changesAtSave ? saved : settings)["settings.ui.language"]);
        }
    }, 800);
}

function setupButtons() {
    document.getElementById("settings-save").addEventListener("click", saveSettings);
    document.getElementById("watched.export").addEventListener("click", exportVideos);
    document.getElementById("watched.import").addEventListener("click", importVideos);
    document.getElementById("watched.clear").addEventListener("click", showConfirmModal);
    document.getElementById("test-sync").addEventListener("click", testSyncConnectivity);
    document.getElementById("force-sync").addEventListener("click", forceSyncAll);
    document.getElementById("force-pull").addEventListener("click", forcePullFromSync);
    document.getElementById("clear-oldest").addEventListener("click", clearOldestVideosHandler);
    document.getElementById("view-changelog").addEventListener("click", () => {
        brwsr.tabs.create({ url: brwsr.runtime.getURL("pages/changelog.html") });
    });

    // Modal event listeners
    document.getElementById("modal-cancel").addEventListener("click", hideConfirmModal);
    document.getElementById("modal-confirm").addEventListener("click", performClearVideos);
    document.getElementById("confirm-modal").querySelector(".modal__backdrop").addEventListener("click", hideConfirmModal);

    // Escape key to close modal
    document.addEventListener("keydown", function(event) {
        if (event.key === "Escape") {
            const modal = document.getElementById("confirm-modal");
            if (!modal.classList.contains("hidden")) {
                hideConfirmModal();
            }
        }
    });
}

async function exportVideos() {
    await loadWatchedVideos();

    // the history only: storage.local also holds the settings cache and other keys
    const history = {};
    for (const key of Object.keys(watchedVideos)) {
        if (isHistoryOperation(key) && isHistoryTimestamp(watchedVideos[key])) {
            history[key] = watchedVideos[key];
        }
    }
    const videoCount = Object.keys(history).length;
    download("[Better Subs] video export " + new Date() + ".json", JSON.stringify(history), "application/json");
    showToast(msgCount("settings_toastExported", videoCount), "success");
}

// The history operations of an import file (an object, as exportVideos() writes it): operations
// (w/n + video id) and, from old versions, bare video ids (watched), each with a timestamp above 0.
// Anything else is skipped. A video with both operations in the file keeps the one the sync rule
// picks, so the result doesn't depend on the order of the keys.
function collectImportOperations(parsed) {
    const operations = {};
    for (const key of Object.keys(parsed)) {
        const timestamp = parsed[key];
        if (!isHistoryTimestamp(timestamp)) {
            continue;
        }
        let operation;
        if (isHistoryOperation(key)) {
            operation = key;
        } else if (LEGACY_VIDEO_ID_PATTERN.test(key)) {
            operation = 'w' + key;
        } else {
            continue;
        }
        if (operation in operations) {
            operations[operation] = Math.max(operations[operation], timestamp);
        } else if (syncedOperationWins(operations, operation, timestamp)) {
            operations[operation] = timestamp;
            delete operations[getOppositeOperation(operation)];
        }
    }
    return operations;
}

async function importVideos() {
    const file = document.getElementById("watched.import.file").files[0];

    if (!file) {
        showToast(msg("settings_toastSelectFile"), "error");
        return;
    }

    const text = await file.text();

    // the whole file is checked before anything changes
    let operations;
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("not an object");
        }
        operations = collectImportOperations(parsed);
    } catch (e) {
        showToast(msg("settings_toastImportError"), "error");
        return;
    }
    const parsedVideos = Object.keys(operations).length;
    if (parsedVideos === 0) {
        showToast(msg("settings_toastImportNoVideos"), "error");
        return;
    }

    try {
        // an import must not override a newer operation already on this device
        if (!await loadWatchedVideos()) {
            throw new Error("Watch history not loaded");
        }
        // what the sync rule lets in, written before the opposite operations are removed: a failed
        // write leaves the history as it was
        const accepted = {};
        for (const operation of Object.keys(operations)) {
            if (!watchedVideos[operation] && syncedOperationWins(watchedVideos, operation, operations[operation])) {
                accepted[operation] = operations[operation];
            }
        }
        const acceptedKeys = Object.keys(accepted);
        if (acceptedKeys.length > 0) {
            const opposites = acceptedKeys.map(getOppositeOperation);
            await storageSetStrict("local", accepted);
            try {
                await storageRemoveStrict("local", opposites);
            } catch (error) {
                // not both operations of a video in storage
                await storageRemoveStrict("local", acceptedKeys).catch(() => {});
                throw error;
            }
            Object.assign(watchedVideos, accepted);
            for (const key of opposites) {
                delete watchedVideos[key];
            }
        }
        const syncedVideos = await syncWatchedVideos();

        if (syncedVideos < parsedVideos) {
            showToast(msgCount("settings_toastImportedPartly", parsedVideos, [formatNumber(syncedVideos)]), "success");
        }
        else {
            showToast(msgCount("settings_toastImported", parsedVideos), "success");
        }

        // Clear the file input
        document.getElementById("watched.import.file").value = "";
    } catch (e) {
        showToast(msg("settings_toastImportError"), "error");
    }
}

function showConfirmModal() {
    previouslyFocusedElement = document.activeElement;
    const modal = document.getElementById("confirm-modal");
    modal.classList.remove("hidden");
    // Focus the cancel button when modal opens
    document.getElementById("modal-cancel").focus();
}

function hideConfirmModal() {
    document.getElementById("confirm-modal").classList.add("hidden");
    document.querySelector('input[name="clear-scope"][value="both"]').checked = true;
    // Restore focus to the element that opened the modal
    if (previouslyFocusedElement) {
        previouslyFocusedElement.focus();
        previouslyFocusedElement = null;
    }
}

const LOCAL_REMOVE_CHUNK = 500;
// How often a clear is repeated when another context put history back while it ran
const CLEAR_REPAIR_ATTEMPTS = 2;

async function removeLocalHistory(keys) {
    for (let i = 0; i < keys.length; i += LOCAL_REMOVE_CHUNK) {
        await storageRemoveStrict("local", keys.slice(i, i + LOCAL_REMOVE_CHUNK));
    }
}

function dropMemoryHistory() {
    for (const key of Object.keys(watchedVideos).filter(isLocalHistoryKey)) {
        delete watchedVideos[key];
    }
}

// More batch keys than the sync quota has room for (about 13 batches of SYNC_BATCH_MAX_CHARS)
const SYNC_BATCH_KEYS_CLEARED = 32;

// The batch keys a clear covers: those sync storage had when it was read, and every key a context
// may have added since, so that a batch written in between doesn't outlive the clear
function syncBatchKeysToClear(syncData) {
    const keys = new Set(Object.keys(syncData).filter(key => key.indexOf(VIDEO_WATCH_KEY) === 0 && key !== SYNC_META_KEY));
    for (let i = 0; i < SYNC_BATCH_KEYS_CLEARED; i++) {
        keys.add(VIDEO_WATCH_KEY + i);
    }
    return [...keys];
}

// Removes the watch history from sync storage in one call: other contexts never see the batches go
// one by one, and packed batches are never left without SYNC_META_KEY
async function removeSyncHistory(syncData) {
    const keys = [SYNC_META_KEY, ...syncBatchKeysToClear(syncData)];
    // this page's own change: its storage listener must not reload the history for it
    ownSyncWrites = {};
    ownSyncRemovals = new Set(keys);
    await storageRemoveStrict("sync", keys);
}

// Clear on every synced device: one write empties every batch and sets SYNC_META_KEY's clearedAt
// (devices that read it delete their history), then the emptied batches are removed
async function propagateSyncClear(syncData, clearedAt) {
    const batchKeys = syncBatchKeysToClear(syncData);
    const written = { [SYNC_META_KEY]: { version: SYNC_FORMAT_VERSION, clearedAt } };
    for (const key of batchKeys) {
        written[key] = [];
    }
    ownSyncWrites = {};
    for (const key in written) {
        ownSyncWrites[key] = JSON.stringify(written[key]);
    }
    ownSyncRemovals = new Set(batchKeys);
    await storageSetStrict("sync", written);
    await storageRemoveStrict("sync", batchKeys);
}

// Whether storage holds what the clear of this scope leaves
function isClearDone(scope, localData, syncData, clearedAt) {
    const syncHistory = Object.keys(syncData).filter(key => key.indexOf(VIDEO_WATCH_KEY) === 0);
    if (scope === "propagate") {
        const meta = syncData[SYNC_META_KEY];
        if (!meta || meta.clearedAt !== clearedAt) {
            return false;
        }
        // nothing a context wrote back next to the sentinel
        if (syncHistory.some(key => key !== SYNC_META_KEY && !(Array.isArray(syncData[key]) && syncData[key].length === 0))) {
            return false;
        }
    } else if (scope === "both" || scope === "sync") {
        if (syncHistory.length > 0) {
            return false;
        }
    }
    if (scope === "both" || scope === "propagate") {
        if (Object.keys(localData).some(isLocalHistoryKey)) {
            return false;
        }
    }
    return true;
}

// Deletes the watch history in the scope chosen in the dialog: both, propagate (both, and every synced
// device), local or sync. Reads both stores first and changes nothing if that fails; stops at the
// first failing step. Sync goes first, in one call, then local, then the other contexts are told
// (writeLocalReset), so that none merges the old sync history into the emptied local one. Then the
// result is checked: a context may have written its old history back in the meantime.
async function clearWatchHistory(scope) {
    const clearLocal = scope === "both" || scope === "propagate" || scope === "local";
    const clearSync = scope === "both" || scope === "propagate" || scope === "sync";

    let localData = await storageGetStrict("local", null);
    let syncData = await storageGetStrict("sync", null);

    let clearedAt = null;
    if (scope === "propagate") {
        // newer than any clear this device has seen
        clearedAt = Math.max(Date.now(), (localData[CLEAR_SENTINEL_KEY] || 0) + 1,
            ((syncData[SYNC_META_KEY] && syncData[SYNC_META_KEY].clearedAt) || 0) + 1);
    }

    for (let attempt = 0; ; attempt++) {
        if (scope === "propagate") {
            // this device has applied the clear: in memory first, so this page doesn't reload the
            // history when its own write arrives, in storage once sync has it
            const previous = watchedVideos[CLEAR_SENTINEL_KEY];
            watchedVideos[CLEAR_SENTINEL_KEY] = clearedAt;
            try {
                await propagateSyncClear(syncData, clearedAt);
                // The history goes before the sentinel is stored: a context that reads storage.local
                // in between finds no sentinel and applies the clear itself, where a sentinel next to
                // the old history would let it write that history back to sync.
                await removeLocalHistory(Object.keys(localData).filter(isLocalHistoryKey));
                dropMemoryHistory();
                await storageSetStrict("local", { [CLEAR_SENTINEL_KEY]: clearedAt });
                await writeLocalReset();
            } catch (error) {
                watchedVideos[CLEAR_SENTINEL_KEY] = previous;
                if (previous === undefined) {
                    delete watchedVideos[CLEAR_SENTINEL_KEY];
                }
                throw error;
            }
        } else if (clearSync) {
            await removeSyncHistory(syncData);
        }

        if (clearLocal && scope !== "propagate") {
            await removeLocalHistory(Object.keys(localData).filter(isLocalHistoryKey));
            dropMemoryHistory();
            await writeLocalReset();
        }

        if (scope === "local") {
            // the other contexts read sync history in again, as this scope means: nothing to check
            return;
        }
        localData = await storageGetStrict("local", null);
        syncData = await storageGetStrict("sync", null);
        if (isClearDone(scope, localData, syncData, clearedAt)) {
            return;
        }
        if (attempt >= CLEAR_REPAIR_ATTEMPTS) {
            throw new Error("watch history was written again while clearing it");
        }
    }
}

async function performClearVideos() {
    const scope = document.querySelector('input[name="clear-scope"]:checked').value;
    hideConfirmModal();

    try {
        await clearWatchHistory(scope);
    } catch (error) {
        logError({message: "Failed to clear watch history: " + error.message, stack: error?.stack || ""});
        showToast(msg("settings_toastClearFailed", [error.message]), "error");
        await runSyncDiagnostics();
        return;
    }

    const clearedMessages = {
        both: msg("settings_toastClearedBoth"),
        propagate: msg("settings_toastClearedPropagate"),
        local: msg("settings_toastClearedLocal"),
        sync: msg("settings_toastClearedSync"),
    };
    showToast(clearedMessages[scope], "success");

    // Refresh diagnostics display
    await runSyncDiagnostics();
}

function displayVersion() {
    const versionElement = document.getElementById("extension-version");
    if (versionElement && brwsr.runtime.getManifest) {
        const manifest = brwsr.runtime.getManifest();
        versionElement.textContent = manifest.version;
    }
}

// Toast notification system
function showToast(message, type = "success") {
    const container = document.getElementById("toast-container");
    if (!container) return;

    const toast = document.createElement("div");
    toast.className = `toast toast--${type}`;

    // Create icon SVG using DOM methods to avoid innerHTML injection
    const iconSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    iconSvg.setAttribute("class", "toast__icon");
    iconSvg.setAttribute("viewBox", "0 0 24 24");
    iconSvg.setAttribute("fill", "currentColor");

    const iconPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    if (type === "success") {
        iconPath.setAttribute("d", "M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z");
    } else {
        iconPath.setAttribute("d", "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z");
    }
    iconSvg.appendChild(iconPath);

    const messageSpan = document.createElement("span");
    messageSpan.textContent = message;

    toast.appendChild(iconSvg);
    toast.appendChild(messageSpan);
    container.appendChild(toast);

    // Auto-remove after delay
    setTimeout(() => {
        toast.classList.add("toast--hiding");
        setTimeout(() => {
            toast.remove();
        }, 300);
    }, 3000);
}

// Sync Diagnostics Functions
// options.keepResult: the result line shows an action's outcome (Clear Oldest, Force Pull) that must
// stay, so the sync count warning doesn't replace it. On page load the argument is the DOM event.
async function runSyncDiagnostics(options) {
    const keepResult = Boolean(options && options.keepResult === true);
    try {
        const {syncBytes, syncVideoCount, localVideoCount, warning} = await getSyncDiagnostics();

        // Update UI
        const usagePercent = (syncBytes / SYNC_QUOTA_BYTES) * 100;
        const usageEl = document.getElementById("sync-storage-usage");
        usageEl.textContent = msg("settings_syncUsage", [formatNumber(syncBytes / 1024, {minimumFractionDigits: 1, maximumFractionDigits: 1})]);

        // Color-code usage based on quota usage
        if (usagePercent > 95) {
            usageEl.style.color = "var(--color-error-text)";  // Red
        } else if (usagePercent > 80) {
            usageEl.style.color = "var(--color-quota-warn)";  // Orange
        } else {
            usageEl.style.color = "";  // Reset to default
        }

        document.getElementById("sync-video-count").textContent = formatNumber(syncVideoCount);
        document.getElementById("local-video-count").textContent = formatNumber(localVideoCount);

        // Show warning if videos not syncing
        const resultEl = document.getElementById("sync-result");
        if (keepResult) {
            // the action's message stays
        } else if (warning) {
            resultEl.textContent = warning;
            resultEl.className = "sync-result sync-result--warning";
        } else {
            resultEl.textContent = "";
            resultEl.className = "sync-result";
        }
    } catch (error) {
        document.getElementById("sync-storage-usage").textContent = msg("settings_error");
        document.getElementById("sync-video-count").textContent = msg("settings_error");
        document.getElementById("local-video-count").textContent = msg("settings_error");
        logError({message: "Failed to run sync diagnostics", stack: error?.stack || ""});
    }
}

async function testSyncConnectivity() {
    const resultEl = document.getElementById("sync-result");
    const testKey = "_sync_test_" + Date.now();
    const testValue = "test_" + Math.random();

    resultEl.textContent = msg("settings_testSyncRunning");
    resultEl.className = "sync-result sync-result--info";

    try {
        // Write to sync
        await new Promise((resolve, reject) => {
            brwsr.storage.sync.set({ [testKey]: testValue }, () => {
                if (brwsr.runtime.lastError) {
                    reject(new Error(brwsr.runtime.lastError.message));
                } else {
                    resolve();
                }
            });
        });

        // Read back
        const result = await syncStorageGet(testKey);

        // Cleanup
        await new Promise((resolve, reject) => {
            brwsr.storage.sync.remove(testKey, () => {
                if (brwsr.runtime.lastError) {
                    reject(new Error(brwsr.runtime.lastError.message));
                } else {
                    resolve();
                }
            });
        });

        if (result[testKey] === testValue) {
            resultEl.textContent = msg("settings_testSyncWorking");
            resultEl.className = "sync-result sync-result--success";
        } else {
            resultEl.textContent = msg("settings_testSyncMismatch");
            resultEl.className = "sync-result sync-result--error";
        }
    } catch (error) {
        resultEl.textContent = msg("settings_testSyncFailed", [error.message]);
        resultEl.className = "sync-result sync-result--error";
    }
}

async function forceSyncAll() {
    const resultEl = document.getElementById("sync-result");

    resultEl.textContent = msg("settings_forceSyncRunning");
    resultEl.className = "sync-result sync-result--info";

    try {
        await loadWatchedVideos();
        const syncedCount = await syncWatchedVideos();

        resultEl.textContent = msgCount("settings_forceSyncDone", syncedCount);
        resultEl.className = "sync-result sync-result--success";

        // Refresh diagnostics display
        await runSyncDiagnostics();
    } catch (error) {
        resultEl.textContent = msg("settings_forceSyncFailed", [error.message]);
        resultEl.className = "sync-result sync-result--error";
    }
}

// Memory takes what storage.local holds, after an action failed part-way. Not loadWatchedVideos():
// that would merge sync storage into local.
async function reloadMemoryFromLocal() {
    const localData = await localStorageGet(null);
    if (!localData) {
        return;
    }
    dropMemoryHistory();
    for (const key of Object.keys(localData).filter(isLocalHistoryKey)) {
        watchedVideos[key] = localData[key];
    }
}

// Replaces this device's watch history with what sync storage holds. Sync is read and checked
// (parseSyncHistory) before anything changes; the new history is written before the old is removed,
// so a failure leaves at least one of them whole.
async function forcePullFromSync() {
    const resultEl = document.getElementById("sync-result");

    resultEl.textContent = msg("settings_forcePullRunning");
    resultEl.className = "sync-result sync-result--info";

    let changed = false;
    try {
        const syncData = await storageGetStrict("sync", null);
        const parsed = parseSyncHistory(syncData);
        if (parsed.entries.length === 0) {
            resultEl.textContent = msg("settings_forcePullNothing");
            resultEl.className = "sync-result sync-result--warning";
            return;
        }
        const pulled = buildHistoryFromSync(parsed, Date.now());

        const localData = await storageGetStrict("local", null);
        const pulledKeys = Object.keys(pulled);
        // one write: if it fails, the old history is whole, timestamps included
        await storageSetStrict("local", pulled);
        changed = true;
        await removeLocalHistory(Object.keys(localData).filter(key => isLocalHistoryKey(key) && !(key in pulled)));

        dropMemoryHistory();
        Object.assign(watchedVideos, pulled);

        if (parsed.clearedAt > (localData[CLEAR_SENTINEL_KEY] || 0)) {
            await storageSetStrict("local", { [CLEAR_SENTINEL_KEY]: parsed.clearedAt });
            watchedVideos[CLEAR_SENTINEL_KEY] = parsed.clearedAt;
        }
        await writeLocalReset();

        // A context that still had the old history may have written it to sync while this ran, and
        // every context then reads it back in: that is not what was pulled
        const syncAfter = parseSyncHistory(await storageGetStrict("sync", null));
        if (JSON.stringify(syncAfter.entries) !== JSON.stringify(parsed.entries)) {
            throw new Error("sync storage changed during the pull, try again");
        }

        resultEl.textContent = msgCount("settings_forcePullDone", pulledKeys.length);
        resultEl.className = "sync-result sync-result--success";

        await runSyncDiagnostics({keepResult: true});
    } catch (error) {
        if (changed) {
            await reloadMemoryFromLocal();
            // the other contexts may have heard of some of the change
            await writeLocalReset().catch(logError);
        }
        resultEl.textContent = msg("settings_forcePullFailed", [error.message]);
        resultEl.className = "sync-result sync-result--error";
    }
}

async function clearOldestVideosHandler() {
    const countInput = document.getElementById("clear-oldest-count");
    const resultEl = document.getElementById("sync-result");

    // a whole number from 1 to CLEAR_OLDEST_MAX, nothing else ("1e3", "1.5", "-1", "" are refused)
    const value = countInput.value.trim();
    const count = /^\d+$/.test(value) ? Number(value) : NaN;
    if (!(count >= 1 && count <= CLEAR_OLDEST_MAX)) {
        countInput.setAttribute("aria-invalid", "true");
        resultEl.textContent = msg("settings_clearOldestInvalid", [formatNumber(1), formatNumber(CLEAR_OLDEST_MAX)]);
        resultEl.className = "sync-result sync-result--error";
        return;
    }
    countInput.removeAttribute("aria-invalid");

    resultEl.textContent = msgCount("settings_clearOldestRunning", count);
    resultEl.className = "sync-result sync-result--info";

    try {
        if (!await loadWatchedVideos()) {
            throw new Error("could not read the watch history");
        }
        const removed = await clearOldestVideos(count);

        resultEl.textContent = msgCount("settings_clearOldestDone", removed);
        resultEl.className = "sync-result sync-result--success";

        // Refresh diagnostics display
        await runSyncDiagnostics({keepResult: true});
    } catch (error) {
        resultEl.textContent = msg("settings_clearOldestFailed", [error.message]);
        resultEl.className = "sync-result sync-result--error";
    }
}

// --- Channel exceptions (#280) ---
// Saved straight away on add and remove, under their own storage key (see channelExceptions.js),
// so the "Save Settings" button neither needs to be pressed nor can drop them.

function initChannelExceptions() {
    const form = document.getElementById("channel-exceptions-form");
    if (!form) {
        return;
    }
    form.addEventListener("submit", addChannelExceptionFromInput);
    document.getElementById("channel-exceptions-input").addEventListener("input", () => showChannelExceptionError(null));

    // edits from a channel page, another settings tab or another device
    channelExceptionsChangedCallbacks.push(renderChannelExceptions);

    loadChannelExceptions().then(renderChannelExceptions).catch(logError);
}

function showChannelExceptionError(message) {
    const error = document.getElementById("channel-exceptions-error");
    const input = document.getElementById("channel-exceptions-input");
    error.textContent = message || "";
    error.classList.toggle("hidden", !message);
    if (message) {
        input.setAttribute("aria-invalid", "true");
    } else {
        input.removeAttribute("aria-invalid");
    }
}

function describeChannel(channel) {
    return channel.handle ? "@" + channel.handle : channel.id;
}

function renderChannelExceptions(list) {
    const listElem = document.getElementById("channel-exceptions-list");
    if (!listElem) {
        return;
    }
    listElem.replaceChildren();

    for (const entry of list) {
        const channel = parseChannelException(entry);
        if (!channel) {
            continue;
        }

        const item = document.createElement("li");
        item.classList.add("channel-exceptions__item");

        const name = document.createElement("span");
        name.classList.add("channel-exceptions__channel");
        if (channel.handle) {
            const handle = document.createElement("span");
            handle.classList.add("channel-exceptions__handle");
            handle.textContent = "@" + channel.handle;
            name.appendChild(handle);
        }
        if (channel.id) {
            const id = document.createElement("span");
            id.classList.add("channel-exceptions__id");
            id.textContent = channel.id;
            name.appendChild(id);
        }
        name.title = [channel.handle ? "@" + channel.handle : null, channel.id].filter(Boolean).join(" · ");

        const remove = document.createElement("button");
        remove.type = "button";
        remove.classList.add("btn", "btn-secondary", "channel-exceptions__remove");
        remove.textContent = msg("settings_exceptionsRemove");
        remove.setAttribute("aria-label", msg("settings_exceptionsRemoveLabel", [describeChannel(channel)]));
        remove.addEventListener("click", () => removeChannelExceptionClicked(channel));

        item.appendChild(name);
        item.appendChild(remove);
        listElem.appendChild(item);
    }

    document.getElementById("channel-exceptions-empty").classList.toggle("hidden", listElem.childElementCount > 0);
}

async function addChannelExceptionFromInput(event) {
    event.preventDefault();
    const input = document.getElementById("channel-exceptions-input");
    const channel = parseChannelInput(input.value);
    if (!channel) {
        showChannelExceptionError(msg("settings_exceptionsInvalidInput"));
        return;
    }

    let added = false;
    try {
        const list = await updateChannelExceptions(current => {
            added = !isChannelInExceptions(current, channel);
            return addChannelException(current, channel).list;
        });
        renderChannelExceptions(list);
    } catch (e) {
        showChannelExceptionError(e.message);
        return;
    }

    input.value = "";
    showChannelExceptionError(null);
    showToast(added
        ? msg("settings_toastExceptionAdded", [describeChannel(channel)])
        : msg("settings_toastExceptionAlreadyListed", [describeChannel(channel)]), "success");
}

async function removeChannelExceptionClicked(channel) {
    try {
        const list = await updateChannelExceptions(current => removeChannelException(current, channel));
        renderChannelExceptions(list);
        showToast(msg("settings_toastExceptionRemoved", [describeChannel(channel)]), "success");
    } catch (e) {
        logError(e);
        showToast(msg("settings_toastExceptionRemoveFailed", [describeChannel(channel), e.message]), "error");
    }
}

// --- Title patterns (#70) ---
// Saved with "Save Settings" like the other settings (settings.hide.title.patterns). The summary of
// the collapsed "Advanced filters" section says how many patterns are active, so a hidden video isn't
// a mystery while it's closed.

function initTitlePatterns() {
    const textarea = document.getElementById("settings.hide.title.patterns");
    if (!textarea) {
        return;
    }
    textarea.addEventListener("input", updateTitlePatternsStatus);
    updateTitlePatternsStatus();
}

// The summary's status and the inline errors, for what's in the text area now
function updateTitlePatternsStatus() {
    const textarea = document.getElementById("settings.hide.title.patterns");
    const status = document.getElementById("advanced-filters-status");
    const error = document.getElementById("title-patterns-error");
    if (!textarea || !status || !error) {
        return;
    }

    const {patterns, errors} = parseTitlePatterns(textarea.value);
    const bytes = getTitlePatternsBytes(textarea.value);
    const tooLong = bytes > MAX_TITLE_PATTERNS_BYTES;

    const parts = [];
    if (patterns.length > 0) {
        parts.push(msgCount("settings_titlePatternsCount", patterns.length));
    }
    if (errors.length > 0) {
        parts.push(msgCount("settings_titlePatternsInvalid", errors.length));
    }
    status.textContent = parts.join(" · ");
    status.classList.toggle("hidden", parts.length === 0);

    const messages = errors.map(e => msg("settings_titlePatternsLineError", [formatNumber(e.line), e.message]));
    if (tooLong) {
        messages.unshift(msg("settings_titlePatternsTooLong", [formatNumber(bytes), formatNumber(MAX_TITLE_PATTERNS_BYTES)]));
    }
    error.textContent = messages.join("\n");
    error.classList.toggle("hidden", messages.length === 0);
    if (messages.length > 0) {
        textarea.setAttribute("aria-invalid", "true");
    } else {
        textarea.removeAttribute("aria-invalid");
    }
}

// Whether the patterns fit their share of sync storage; if not, says so and shows them. Invalid lines
// don't stop a save: they're skipped where videos are hidden.
function checkTitlePatternsFit() {
    const textarea = document.getElementById("settings.hide.title.patterns");
    if (!textarea || getTitlePatternsBytes(textarea.value) <= MAX_TITLE_PATTERNS_BYTES) {
        return true;
    }
    updateTitlePatternsStatus();
    document.getElementById("advanced-filters").open = true;
    textarea.focus();
    showToast(msg("settings_toastTitlePatternsTooLong"), "error");
    return false;
}
