log("Initializing settings page...");

document.addEventListener("DOMContentLoaded", setupButtons);
document.addEventListener("DOMContentLoaded", initSettings);
document.addEventListener("DOMContentLoaded", displayVersion);
document.addEventListener("DOMContentLoaded", runSyncDiagnostics);
document.addEventListener("DOMContentLoaded", initChannelExceptions);
document.addEventListener("DOMContentLoaded", initTitlePatterns);

// "Show changelog on update" can also be switched on the changelog page (#321), often opened from here
// with View Changelog: follow it, or this page's next Save would put the old value back
brwsr.storage.onChanged.addListener(followChangelogAutoOpen);

function followChangelogAutoOpen(changes, areaName) {
    let change = changes[SETTINGS_KEY];
    if (areaName !== "sync" || !change || !change.newValue) {
        return;
    }
    let key = "settings.changelog.auto.open";
    let value = change.newValue[key];
    if (typeof value !== "boolean" || (change.oldValue && change.oldValue[key] === value)) {
        return; // unchanged: keep what the user may have flipped here without saving
    }
    settings[key] = value;
    let elem = document.getElementById(key);
    if (elem) {
        elem.checked = value;
    }
}

// Track the element that opened the modal for focus restoration
let previouslyFocusedElement = null;

function initSettings() {
    if (settingsLoaded) {
        hideSpinners();
        showSettings();
        updateSettings();
    } else {
        settingsLoadedCallbacks.push(hideSpinners, showSettings, updateSettings);
    }
}

function updateSettings() {
    for (let key in settings) {
        let elem = document.getElementById(key);
        if (elem) {
            if (elem.matches('input[type="checkbox"]')) {
                elem.checked = settings[key];
            } else if (elem.matches('select')) {
                elem.value = settings[key];
            } else {
                elem.value = settings[key];
            }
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

function saveSettings() {
    if (!checkTitlePatternsFit()) {
        return;
    }

    let values = {};

    for (let elem of document.querySelectorAll("[id^='settings.']")) {
        if (elem.matches('input[type="checkbox"]')) {
            values[elem.id] = elem.checked;
        } else if (elem.matches('select')) {
            // numeric selects (log level) store numbers, the others their option value
            values[elem.id] = typeof DEFAULT_SETTINGS[elem.id] === "number" ? parseInt(elem.value, 10) : elem.value;
        } else if (elem.matches('input[type="number"]') && typeof DEFAULT_SETTINGS[elem.id] === "number") {
            // numeric settings store numbers; an empty or invalid field keeps the default, and a
            // number under the field's min is raised to it
            let number = Number(elem.value);
            let min = elem.min === "" ? -Infinity : Number(elem.min);
            values[elem.id] = elem.value.trim() !== "" && Number.isFinite(number) ? Math.max(number, min) : DEFAULT_SETTINGS[elem.id];
        } else {
            values[elem.id] = elem.value;
        }
    }

    log("Saving values:" + JSON.stringify(values));

    // Save to both sync (for cross-device) and local (for fast cache)
    brwsr.storage.sync.set({[SETTINGS_KEY]: values}, () => {
        if (brwsr.runtime.lastError) {
            logError("Warning: Failed to sync settings: " + brwsr.runtime.lastError.message);
            showToast(msg("settings_toastSyncFailed"), "error");
        } else {
            showToast(msg("settings_toastSaved"), "success");
            // a new language: the page reloads in it, once "saved" could be read
            setTimeout(() => followUiLanguage(values["settings.ui.language"]), 800);
        }
    });
    brwsr.storage.local.set({[SETTINGS_LOCAL_KEY]: values});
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

    const videoCount = Object.keys(watchedVideos).length;
    download("[Better Subs] video export " + new Date() + ".json", JSON.stringify(watchedVideos), "application/json");
    showToast(msgCount("settings_toastExported", videoCount), "success");
}

async function importVideos() {
    const file = document.getElementById("watched.import.file").files[0];

    if (!file) {
        showToast(msg("settings_toastSelectFile"), "error");
        return;
    }

    const text = await file.text();

    try {
        let parsed = JSON.parse(text);
        let parsedVideos = 0;

        for (const videoIdOrOperation of Object.keys(parsed)) {
            if (typeof parsed[videoIdOrOperation] !== 'number') {
                continue;
            }
            parsedVideos++;

            if (videoIdOrOperation.length === 11) {
                // old format
                watchVideo(videoIdOrOperation, parsed[videoIdOrOperation]);
            }
            else if (videoIdOrOperation.length === 12) {
                // new format
                saveVideoOperation(videoIdOrOperation, parsed[videoIdOrOperation]);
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

// Helper to promisify storage operations for Chrome compatibility
function storageLocalRemove(keys) {
    return new Promise((resolve, reject) => {
        brwsr.storage.local.remove(keys, () => {
            if (brwsr.runtime.lastError) {
                reject(new Error(brwsr.runtime.lastError.message));
            } else {
                resolve();
            }
        });
    });
}

function storageSyncRemove(key) {
    return new Promise((resolve, reject) => {
        brwsr.storage.sync.remove(key, () => {
            if (brwsr.runtime.lastError) {
                reject(new Error(brwsr.runtime.lastError.message));
            } else {
                resolve();
            }
        });
    });
}

async function performClearVideos() {
    const scope = document.querySelector('input[name="clear-scope"]:checked').value;
    hideConfirmModal();

    const clearLocal = scope === "both" || scope === "propagate" || scope === "local";
    const clearSync = scope === "both" || scope === "propagate" || scope === "sync";

    if (clearLocal) {
        // Clear only watched-video-related data from local storage, preserving settings
        const localData = await localStorageGet(null);
        const localWatchedKeys = Object.keys(localData || {}).filter(
            key => isVideoKey(key) || key.length === 11
        );

        const chunkSize = 500;
        for (let i = 0; i < localWatchedKeys.length; i += chunkSize) {
            const chunk = localWatchedKeys.slice(i, i + chunkSize);
            await storageLocalRemove(chunk);
        }

        // Clear in-memory watched videos (current + legacy format)
        for (const key of Object.keys(watchedVideos).filter(
            k => isVideoKey(k) || k.length === 11
        )) {
            delete watchedVideos[key];
        }
    }

    if (clearSync) {
        const syncData = await syncStorageGet(null);
        const syncBatchKeys = Object.keys(syncData || {}).filter(key => key.indexOf(VIDEO_WATCH_KEY) === 0);

        if (scope === "propagate") {
            // Remove batch keys but preserve vw_meta
            for (const key of syncBatchKeys.filter(key => key !== SYNC_META_KEY)) {
                await storageSyncRemove(key);
            }

            // Write clearedAt sentinel to vw_meta
            const clearTimestamp = Date.now();
            await new Promise((resolve, reject) => {
                brwsr.storage.sync.set({ [SYNC_META_KEY]: { version: SYNC_FORMAT_VERSION, clearedAt: clearTimestamp } }, () => {
                    if (brwsr.runtime.lastError) {
                        reject(new Error(brwsr.runtime.lastError.message));
                    } else {
                        resolve();
                    }
                });
            });

            // Store sentinel locally so this device doesn't re-clear
            watchedVideos[CLEAR_SENTINEL_KEY] = clearTimestamp;
            brwsr.storage.local.set({ [CLEAR_SENTINEL_KEY]: clearTimestamp });
        } else {
            // Remove ALL vw_* keys including vw_meta
            for (const key of syncBatchKeys) {
                await storageSyncRemove(key);
            }
        }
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
async function runSyncDiagnostics() {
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
        if (warning) {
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

async function forcePullFromSync() {
    const resultEl = document.getElementById("sync-result");

    resultEl.textContent = msg("settings_forcePullRunning");
    resultEl.className = "sync-result sync-result--info";

    try {
        // Clear all local video keys (current + legacy format) so loadWatchedVideos re-imports everything from sync
        const localData = await localStorageGet(null);
        const localVideoKeys = Object.keys(localData || {}).filter(
            key => isVideoKey(key) || key.length === 11
        );

        const chunkSize = 500;
        for (let i = 0; i < localVideoKeys.length; i += chunkSize) {
            const chunk = localVideoKeys.slice(i, i + chunkSize);
            await storageLocalRemove(chunk);
        }

        // Reset in-memory video keys (current + legacy format)
        for (const key of Object.keys(watchedVideos).filter(
            k => isVideoKey(k) || k.length === 11
        )) {
            delete watchedVideos[key];
        }

        // Reload from sync — since local video keys are gone, all sync entries will be written
        await loadWatchedVideos();

        const pulledCount = Object.keys(watchedVideos).filter(isVideoKey).length;
        resultEl.textContent = msgCount("settings_forcePullDone", pulledCount);
        resultEl.className = "sync-result sync-result--success";

        await runSyncDiagnostics();
    } catch (error) {
        resultEl.textContent = msg("settings_forcePullFailed", [error.message]);
        resultEl.className = "sync-result sync-result--error";
    }
}

async function clearOldestVideosHandler() {
    const countInput = document.getElementById("clear-oldest-count");
    const count = parseInt(countInput.value, 10) || 500;
    const resultEl = document.getElementById("sync-result");

    resultEl.textContent = msgCount("settings_clearOldestRunning", count);
    resultEl.className = "sync-result sync-result--info";

    try {
        await loadWatchedVideos();
        const removed = await clearOldestVideos(count);

        resultEl.textContent = msgCount("settings_clearOldestDone", removed);
        resultEl.className = "sync-result sync-result--success";

        // Refresh diagnostics display
        await runSyncDiagnostics();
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
