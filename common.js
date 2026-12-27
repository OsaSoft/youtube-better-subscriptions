const PREFIX = "osasoft-better-subscriptions_";

const DEFAULT_SETTINGS = {
    "settings.hide.watched.label": true,
    "settings.hide.watched.all.label": true,
    "settings.hide.watched.ui.stick.right": true,
    "settings.hide.watched.default": true,
    "settings.hide.watched.keep.state": true,
    "settings.hide.watched.refresh.rate": 3000,
    "settings.mark.watched.youtube.watched": false,
    "settings.log.level": 1, // 1=ERROR, 2=WARN, 3=INFO, 4=DEBUG
    "settings.hide.watched.support.channel": true,
    "settings.hide.watched.support.home": true,
    "settings.hide.watched.support.playlist": true,
    "settings.hide.watched.auto.store": true,
    "settings.hide.premieres": false,
    "settings.hide.shorts": false,
    "settings.hide.lives": false,
    "settings.hide.members.only": false,
    "settings.hide.collabs.unsubscribed": false,
    "settings.hide.duration.shorter": false,
    "settings.hide.duration.shorter.minutes": 10,
    "settings.hide.duration.longer": false,
    "settings.hide.duration.longer.minutes": 120,
    "settings.hide.title.patterns": "", // one pattern per line, see parseTitlePatterns()
    "settings.hide.most.relevant": false,
    "settings.hide.mark.watched.button": false,
    "settings.mark.watched.button.compact": true,
    "settings.changelog.auto.open": true,
    "settings.warn.layout.break": true,
    "settings.stop.loading.button.style": "icon-text", // text | icon-text | icon | off
    "settings.ui.language": "", // "" = the browser's language, else a key of UI_LANGUAGES (util.js)
};

const SETTINGS_KEY = "settings";
const SETTINGS_LOCAL_KEY = "settings_cache";

// --- Title patterns (#70) ---
// One pattern per line, each a JavaScript regular expression matched case-insensitively anywhere in
// the title (so a plain word works too). Blank lines and spaces at either end of a line are ignored.
// An invalid line, or one that matches an empty string (so every title, e.g. "trailer|"), is
// reported and skipped, never thrown.

// {patterns: [{line, source, regex}], errors: [{line, source, message}]}, lines numbered from 1
function parseTitlePatterns(text) {
    const patterns = [];
    const errors = [];
    if (typeof text !== "string") {
        return {patterns, errors};
    }
    text.split(/\r?\n/).forEach((rawLine, index) => {
        const source = rawLine.trim();
        if (source === "") {
            return;
        }
        let regex;
        try {
            // "i" only: "g" or "y" would make test() remember where it stopped
            regex = new RegExp(source, "i");
        } catch (e) {
            // the browser's reason, without its "Invalid regular expression: /…/i:" prefix
            errors.push({line: index + 1, source, message: e.message.replace(/^Invalid regular expression: \/.*\/[a-z]*: /s, "")});
            return;
        }
        if (regex.test("")) {
            // it would hide every video, and the feed would keep loading older ones to fill up
            errors.push({line: index + 1, source, message: msg("titlePatterns_matchesEveryTitle")});
            return;
        }
        patterns.push({line: index + 1, source, regex});
    });
    return {patterns, errors};
}

// The bytes the patterns text takes in the settings item in sync storage
function getTitlePatternsBytes(text) {
    return utf8ByteLength(JSON.stringify(typeof text === "string" ? text : ""));
}

// Compiled once per patterns text, not per card per scan: settings is replaced as a whole when it
// loads or changes, so the text itself is the cache key
let compiledTitlePatternsSource = null;
let compiledTitlePatterns = [];

function getTitlePatterns(text) {
    const source = typeof text === "string" ? text : "";
    if (source !== compiledTitlePatternsSource) {
        compiledTitlePatternsSource = source;
        compiledTitlePatterns = parseTitlePatterns(source).patterns.map(pattern => pattern.regex);
    }
    return compiledTitlePatterns;
}

// Whether a title matches one of the patterns in the text; an empty or missing title never does
function matchesTitlePattern(title, text) {
    if (typeof title !== "string" || title.trim() === "") {
        return false;
    }
    return getTitlePatterns(text).some(regex => regex.test(title));
}

let brwsr;
try {
    brwsr = browser;
} catch (e) {
    if (e instanceof ReferenceError) {
        brwsr = chrome;
    }
}

async function syncStorageGet(keys) {
    return new Promise((resolve) => {
        brwsr.storage.sync.get(keys, resolve);
    });
}

// Storage calls that reject when the browser reports an error (runtime.lastError) or a read returns
// nothing, where syncStorageGet() resolves to whatever it got
function storageCallStrict(areaName, method, arg) {
    return new Promise((resolve, reject) => {
        brwsr.storage[areaName][method](arg, result => {
            const error = brwsr.runtime && brwsr.runtime.lastError;
            if (error) {
                reject(new Error(error.message || String(error)));
            } else if (method === 'get' && (!result || typeof result !== 'object')) {
                reject(new Error("storage." + areaName + " returned no data"));
            } else {
                resolve(result);
            }
        });
    });
}

function storageGetStrict(areaName, keys) {
    return storageCallStrict(areaName, 'get', keys);
}

function storageSetStrict(areaName, items) {
    return storageCallStrict(areaName, 'set', items);
}

// --- Watch history ---
// A page keeps the history in memory and records the user's marks in storage.local. Everything else
// (merging with storage.sync, cleaning up) is done by one writer, pages/historyWriter.js in the
// background: no page ever writes the history to storage.sync, or removes an operation.

// The history as this context knows it, see historyCore.js
let watchedVideos = {};
// Whether watchedVideos holds this device's whole watch history, read by loadWatchedVideos(). Pages
// that don't hide videos (watch, shorts) never load it: theirs holds only the videos marked there.
let watchedVideosLoaded = false;
// CLEAR_SENTINEL_KEY as far as this context knows
let watchHistoryClearedAt = 0;

// The operations recorded in this task, waiting for its microtasks to be stored in one write:
// {operations: {operation: time}, stored: promise}
let recordingBatch = null;
// Batches storage.local hasn't confirmed: a load puts them on top of what it read
const unconfirmedBatches = new Set();
// Resolves once the batch before was handed to storage.local, so that batches get there in order
let batchHandedOver = Promise.resolve();
// The loadWatchedVideos() calls in progress: {changes: the storage.onChanged records since the read
// began, outdated: whether the history was reset meanwhile}
const loadsInProgress = new Set();

// Called once the watch history changed in another tab, on another device or on the settings page, or
// a mark made here couldn't be stored
const watchHistoryReloadedCallbacks = [];

function notifyWatchHistoryReloaded() {
    watchHistoryReloadedCallbacks.forEach(callback => callback());
}

// A command to the writer; the promise gives its answer. In a promise's executor because the call
// throws in a page that outlived an update of the extension.
function messageHistoryWriter(command, args = {}) {
    return new Promise(resolve => resolve(brwsr.runtime.sendMessage({ action: HISTORY_ACTION, command, ...args })));
}

// Records an operation the user made, now or at a given time (later if it takes that to win over what
// is known, see timeToWin): in memory at once, in storage.local with everything else recorded in this
// task. An operation that already stands is left as it is. Resolves to whether storage.local has it.
function saveVideoOperation(videoOperation, now) {
    if (watchedVideos[videoOperation] !== undefined) {
        return Promise.resolve(true);
    }
    const time = timeToWin(videoOperation, now || Date.now(), watchedVideos, watchHistoryClearedAt);
    const opposite = getOppositeOperation(videoOperation);
    delete watchedVideos[opposite];
    watchedVideos[videoOperation] = time;

    if (!recordingBatch) {
        recordingBatch = { operations: {}, stored: null };
        unconfirmedBatches.add(recordingBatch);
        recordingBatch.stored = storeBatch(recordingBatch);
    }
    delete recordingBatch.operations[opposite];
    recordingBatch.operations[videoOperation] = time;
    return recordingBatch.stored;
}

async function storeBatch(batch) {
    const previous = batchHandedOver;
    let handOver;
    batchHandedOver = new Promise(resolve => { handOver = resolve; });
    await previous;
    recordingBatch = null;
    const { operations } = batch;
    try {
        if (!watchedVideosLoaded) {
            await fitToStoredHistory(operations);
        }
        // HISTORY_DIRTY_KEY in the same write: the writer finds out about the operations from it, also
        // one that starts only after this page is gone
        const storing = storageSetStrict('local', { ...operations, [HISTORY_DIRTY_KEY]: newDirtyMark() });
        handOver();
        await storing;
        if (batch.isReapplied) {
            // put on top of a load after a reset (Clear, Force Pull), which may have removed it
            unconfirmedBatches.delete(batch);
            await checkOperations(operations);
        }
    } catch (error) {
        logError({message: "Could not store the watch history: " + error.message, stack: error.stack || ""});
        unconfirmedBatches.delete(batch);
        await forgetUnstored(operations);
        return false;
    } finally {
        handOver();
        unconfirmedBatches.delete(batch);
    }
    // for a browser that doesn't wake the background for the storage change
    messageHistoryWriter("wake").catch(() => {});
    return true;
}

// What storage.local has for the operations' videos
async function readStoredOperations(operations) {
    const keys = Object.keys(operations).flatMap(operation => [operation, getOppositeOperation(operation), operation.slice(1)]);
    return storageGetStrict('local', [CLEAR_SENTINEL_KEY, ...keys]);
}

// On a page without the history: gives the operations a time that wins over what is stored. One that
// already stands is recorded again: a video opened again counts as watched now, also against another
// device's "unwatched" that hasn't arrived here yet.
async function fitToStoredHistory(operations) {
    let items;
    try {
        items = await readStoredOperations(operations);
    } catch (error) {
        // better a mark that may lose to one with a time in the future than none
        logError({message: "Could not read the stored state of a video: " + error.message, stack: ""});
        return;
    }
    watchHistoryClearedAt = newestClear(watchHistoryClearedAt, items[CLEAR_SENTINEL_KEY]);
    const stored = readLocalHistory(items);
    for (const operation of Object.keys(operations)) {
        const recordedAt = operations[operation];
        const time = Math.max(stored[operation] || 0, timeToWin(operation, recordedAt, stored, watchHistoryClearedAt));
        operations[operation] = time;
        if (watchedVideos[operation] === recordedAt) {
            watchedVideos[operation] = time;
        }
    }
}

// Operations that couldn't be stored: memory goes back to what is stored for their videos
async function forgetUnstored(operations) {
    let stored = {};
    try {
        stored = readLocalHistory(await readStoredOperations(operations));
    } catch (error) {
        // nothing is known about them then
    }
    for (const operation of Object.keys(operations)) {
        if (watchedVideos[operation] !== operations[operation]) {
            continue; // changed again meanwhile
        }
        delete watchedVideos[operation];
        const known = knownOperation(stored, operation);
        if (known !== null) {
            watchedVideos[known] = stored[known];
        }
    }
    notifyWatchHistoryReloaded();
}

// Anything but a video id (a card without one, a page path segment) is refused: nothing is stored
function watchVideo(videoId, now) {
    return isVideoId(videoId) ? saveVideoOperation('w' + videoId, now) : Promise.resolve(false);
}
function unwatchVideo(videoId, now) {
    return isVideoId(videoId) ? saveVideoOperation('n' + videoId, now) : Promise.resolve(false);
}

// Memory follows storage.local for these operations' videos, where the change events alone don't tell
// what is there. operations: {operation: the time memory may have}
async function checkOperations(operations) {
    let stored;
    try {
        stored = readLocalHistory(await readStoredOperations(operations));
    } catch (error) {
        logError({message: "Could not read the stored state of a video: " + error.message, stack: ""});
        return;
    }
    let changed = false;
    for (const operation of Object.keys(operations)) {
        const known = knownOperation(stored, operation);
        if (watchedVideos[operation] === operations[operation] && stored[operation] !== operations[operation]) {
            // it isn't there any more
            delete watchedVideos[operation];
            changed = true;
        }
        if (known !== null) {
            changed = mergeOperation(watchedVideos, known, stored[known]) || changed;
        }
    }
    if (changed) {
        notifyWatchHistoryReloaded();
    }
}

function takeUnconfirmed(history) {
    for (const batch of unconfirmedBatches) {
        batch.isReapplied = true;
        for (const operation of Object.keys(batch.operations)) {
            mergeOperation(history, operation, batch.operations[operation]);
        }
    }
    return history;
}

// Applies a storage.onChanged record of storage.local to a history and returns whether a video's state
// changed. For the same operation the stored time counts, whatever this context had: the last write is
// what is there. knownOnly: only for the videos the history already has. doubtful gets the operations
// after which the opposite one, passed over before, may be what storage.local has for the video.
function applyHistoryChanges(history, changes, knownOnly = false, doubtful = {}) {
    let changed = false;
    for (const key of Object.keys(changes)) {
        if (!isHistoryOperation(key) || (knownOnly && knownOperation(history, key) === null)) {
            continue;
        }
        const { oldValue, newValue } = changes[key];
        if (newValue === undefined) {
            if (oldValue !== undefined && history[key] === oldValue) {
                delete history[key];
                doubtful[key] = oldValue;
                changed = true;
            }
        } else if (isHistoryTimestamp(newValue)) {
            if (history[key] !== undefined) {
                if (newValue < history[key]) {
                    doubtful[key] = newValue;
                }
                history[key] = newValue;
            } else if (mergeOperation(history, key, newValue)) {
                changed = true;
            }
        }
    }
    return changed;
}

// Reads this device's history from storage.local into memory, with what was marked or changed while it
// was read, and asks the writer to bring in what is new in storage.sync (it arrives as changes of
// storage.local). Resolves to whether it was read; if not, memory is what it was.
async function loadWatchedVideos() {
    const load = { changes: [], outdated: false };
    loadsInProgress.add(load);
    let items;
    try {
        do {
            load.changes = [];
            load.outdated = false;
            items = await storageGetStrict('local', null);
        } while (load.outdated);
    } catch (error) {
        // keep what this context has: an empty history must not be taken for this device's history
        logError({message: "Could not read the watch history from storage.local: " + error.message, stack: ""});
        return false;
    } finally {
        loadsInProgress.delete(load);
    }
    watchHistoryClearedAt = newestClear(watchHistoryClearedAt, items[CLEAR_SENTINEL_KEY]);
    const history = readLocalHistory(items);
    load.changes.forEach(changes => applyHistoryChanges(history, changes));
    watchedVideos = takeUnconfirmed(history);
    watchedVideosLoaded = true;

    messageHistoryWriter("reconcile").catch(() => {});
    return true;
}

brwsr.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') {
        return;
    }
    const cleared = changes[CLEAR_SENTINEL_KEY];
    if (cleared) {
        watchHistoryClearedAt = newestClear(watchHistoryClearedAt, cleared.newValue);
    }
    const reset = changes[LOCAL_RESET_KEY];
    if (reset && reset.newValue !== reset.oldValue) {
        // the history was removed or replaced: what this context has or is reading no longer counts
        loadsInProgress.forEach(load => { load.outdated = true; });
        if (watchedVideosLoaded) {
            loadWatchedVideos().then(loaded => loaded && notifyWatchHistoryReloaded());
        } else {
            watchedVideos = takeUnconfirmed({});
        }
        return;
    }
    loadsInProgress.forEach(load => load.changes.push(changes));
    const doubtful = {};
    if (applyHistoryChanges(watchedVideos, changes, !watchedVideosLoaded, doubtful)) {
        notifyWatchHistoryReloaded();
    }
    if (Object.keys(doubtful).length > 0) {
        checkOperations(doubtful);
    }
});

// Explains why this device has operations that sync storage lacks, or returns null when it has none
function getSyncCountWarning(notSynced, syncBytes) {
    if (notSynced === 0) {
        return null;
    }
    if (syncBytes >= SYNC_QUOTA_NEARLY_FULL_BYTES) {
        return msgCount("sync_warningQuota", notSynced);
    }

    return msgCount("sync_warningNotSyncedYet", notSynced);
}

// What sync storage and this device hold, for the settings page's Sync Diagnostics and the toolbar
// popup (#308). Videos in sync and in local count operations (watched and unwatched); watchedCount is
// the videos stored as watched on this device, notSynced its operations that sync storage doesn't
// have. syncError: why the writer's last pass failed ({message, at, postponed}), null after a good one.
// Rejects when one of the two can't be read.
async function getSyncDiagnostics() {
    const syncData = await storageGetStrict('sync', null);
    const localData = await storageGetStrict('local', null);
    const syncBytes = JSON.stringify(syncData).length;

    const local = readLocalHistory(localData);
    const synced = readSyncHistory(syncData);
    // (an entry without a time gets the oldest: it wins over nothing)
    const notSynced = countNotHeld(local, mergeSyncEntries({}, synced, 0, 0));
    const localOperations = Object.keys(local);
    const writer = localData[HISTORY_WRITER_KEY];
    const syncError = (writer && writer.error) || null;

    return {
        syncBytes,
        syncVideoCount: synced.entries.length,
        localVideoCount: localOperations.length,
        watchedCount: localOperations.filter(key => key[0] === 'w').length,
        notSynced,
        quotaFull: syncBytes >= SYNC_QUOTA_NEARLY_FULL_BYTES,
        syncError,
        warning: syncError === null ? getSyncCountWarning(notSynced, syncBytes)
            : syncError.postponed ? msg("sync_warningPostponed")
                : msg("sync_warningFailed", [syncError.message]),
    };
}

// Messages from the toolbar popup (#308, pages/popup) to the content script (popupStatus.js)
const POPUP_STATUS_ACTION = "ybs-popup-status";
const POPUP_SET_HIDE_WATCHED_ACTION = "ybs-popup-set-hide-watched";

function getCurrentPage() {
    let path = window.location.pathname;
    if (path != null) {
        return path.replace(/\/$/, "");
    }

    return "";
}

function isSubscriptionsPage() {
    return getCurrentPage() === "/feed/subscriptions";
}
