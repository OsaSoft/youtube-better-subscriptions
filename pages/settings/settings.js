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

// Runs a command of the writer (pages/historyWriter.js). Resolves to its answer once it is done; rejects
// with an Error when it failed, with what the answer said about it (postponed, stored), or when the
// background didn't answer.
async function runHistoryCommand(command, args) {
    const answer = await messageHistoryWriter(command, args);
    if (!answer) {
        throw new Error("no answer from the extension's background");
    }
    if (!answer.ok) {
        const {error, ...details} = answer;
        throw Object.assign(new Error(error), details);
    }
    return answer;
}

async function exportVideos() {
    let history;
    try {
        // the history only: storage.local also holds the settings cache and other keys
        history = readLocalHistory(await storageGetStrict("local", null));
    } catch (error) {
        logError({message: "Could not read the watch history: " + error.message, stack: ""});
        showToast(msg("settings_toastExportFailed", [error.message]), "error");
        return;
    }
    const videoCount = Object.keys(history).length;
    download("[Better Subs] video export " + new Date() + ".json", JSON.stringify(history), "application/json");
    showToast(msgCount("settings_toastExported", videoCount), "success");
}

// The history operations of an import file (an object, as exportVideos() writes it): operations
// (w/n + video id) and, from old versions, bare video ids (watched), each with a timestamp above 0.
// Anything else is skipped. A video with several operations in the file keeps the winning one.
function collectImportOperations(parsed) {
    const operations = {};
    for (const key of Object.keys(parsed)) {
        const operation = operationOfItem(key, parsed[key]);
        if (operation !== null) {
            mergeOperation(operations, operation, parsed[key]);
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
    if (Object.keys(operations).length === 0) {
        showToast(msg("settings_toastImportNoVideos"), "error");
        return;
    }

    try {
        const {total, synced} = await runHistoryCommand("import", {operations});

        if (synced < total) {
            showToast(msgCount("settings_toastImportedPartly", total, [formatNumber(synced)]), "success");
        }
        else {
            showToast(msgCount("settings_toastImported", total), "success");
        }

        // Clear the file input
        document.getElementById("watched.import.file").value = "";
    } catch (e) {
        // on this device they are, and the writer goes on trying
        showToast(e.stored ? msg("settings_toastImportNotSynced", [e.message]) : msg("settings_toastImportFailed", [e.message]), "error");
    }

    // Refresh diagnostics display
    await runSyncDiagnostics();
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

// Deletes the watch history in the scope chosen in the dialog: both, propagate (both, and every synced
// device), local or sync
async function performClearVideos() {
    const scope = document.querySelector('input[name="clear-scope"]:checked').value;
    hideConfirmModal();

    try {
        await runHistoryCommand("clear", {scope});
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
// options.keepResult: the result line shows an action's outcome (Force Sync, Clear Oldest, Force Pull)
// that must stay, so the warning doesn't replace it. On page load the argument is the DOM event.
async function runSyncDiagnostics(options) {
    const keepResult = Boolean(options && options.keepResult === true);
    const resultEl = document.getElementById("sync-result");
    const resultBefore = resultEl.textContent;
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
        if (keepResult || resultEl.textContent !== resultBefore) {
            // the action's message stays, also of one started while this was reading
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
        const {syncedCount, droppedCount} = await runHistoryCommand("sync");

        resultEl.textContent = msgCount("settings_forceSyncDone", syncedCount);
        resultEl.className = "sync-result sync-result--success";
        if (droppedCount > 0) {
            resultEl.textContent += ". " + msgCount("sync_warningQuota", droppedCount);
            resultEl.className = "sync-result sync-result--warning";
        }

        // Refresh diagnostics display
        await runSyncDiagnostics({keepResult: true});
    } catch (error) {
        resultEl.textContent = error.postponed ? msg("sync_warningPostponed") : msg("settings_forceSyncFailed", [error.message]);
        resultEl.className = "sync-result " + (error.postponed ? "sync-result--warning" : "sync-result--error");
    }
}

// Replaces this device's watch history with what sync storage holds
async function forcePullFromSync() {
    const resultEl = document.getElementById("sync-result");

    resultEl.textContent = msg("settings_forcePullRunning");
    resultEl.className = "sync-result sync-result--info";

    try {
        const {count, empty} = await runHistoryCommand("forcePull");
        if (empty) {
            resultEl.textContent = msg("settings_forcePullNothing");
            resultEl.className = "sync-result sync-result--warning";
            return;
        }

        resultEl.textContent = msgCount("settings_forcePullDone", count);
        resultEl.className = "sync-result sync-result--success";

        await runSyncDiagnostics({keepResult: true});
    } catch (error) {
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
        const {removed} = await runHistoryCommand("clearOldest", {count});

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
