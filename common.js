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
const VIDEO_WATCH_KEY = "vw_";

// Storage sync set operations may be throttled https://developer.chrome.com/docs/extensions/reference/storage/#property-sync
const WATCHED_SYNC_THROTTLE = 1000;

// Sync format v2: embed real timestamps in sync entries
const SYNC_FORMAT_VERSION = 2;
const SYNC_META_KEY = "vw_meta";
const CLEAR_SENTINEL_KEY = "vw_last_cleared";
// storage.local key the settings page sets (to a new timestamp) after it removed or replaced this
// device's watch history (Clear, Force Pull): every other context then drops the history it has in
// memory and reads it again. Must not be 11 or 12 characters long (see isHistoryOperation).
const LOCAL_RESET_KEY = "vw_local_reset";
// The most videos Clear Oldest removes at once
const CLEAR_OLDEST_MAX = 5000;

// browser.storage.sync total quota (same in Chrome and Firefox)
const SYNC_QUOTA_BYTES = 102400;
// The most the title patterns (#70) may take in the settings item in sync storage, as UTF-8 bytes of
// the JSON string (a backslash counts twice)
const MAX_TITLE_PATTERNS_BYTES = 1024;
// Room syncWatchedVideos() keeps free on top of what the other keys take: the channel exception list
// may still grow to its cap (MAX_CHANNEL_EXCEPTIONS_BYTES in channelExceptions.js), the title patterns
// to theirs, plus some slack for the other settings to grow
const SYNC_RESERVED_BYTES = 1024 + MAX_TITLE_PATTERNS_BYTES + 512;
// syncWatchedVideos() fills the quota with watch history up to that reserve, so sync storage above
// this threshold means older videos were dropped because of the quota
const SYNC_QUOTA_NEARLY_FULL_BYTES = SYNC_QUOTA_BYTES * 0.95;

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

function isVideoKey(key) {
    return key.length === 12 && (key[0] === 'w' || key[0] === 'n');
}

// A watch history operation: 'w' (watched) or 'n' (unwatched) and an 11-character video id
const HISTORY_OPERATION_PATTERN = /^[wn][A-Za-z0-9_-]{11}$/;
// A video id as old versions stored it in storage.local (watched)
const LEGACY_VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

// A YouTube video id: 11 characters of A-Z a-z 0-9 _ -
function isVideoId(value) {
    return typeof value === 'string' && LEGACY_VIDEO_ID_PATTERN.test(value);
}

function isHistoryOperation(key) {
    return typeof key === 'string' && HISTORY_OPERATION_PATTERN.test(key);
}

// A timestamp a history operation may have: ms since the epoch, a finite number of at least one
// second (sync storage keeps whole seconds, and 0 seconds would not be a timestamp there)
function isHistoryTimestamp(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 1000;
}

// A key of storage.local that holds watch history: an operation, or a video id as old versions stored
// it. Nothing else: the destructive actions delete these keys.
function isLocalHistoryKey(key) {
    return HISTORY_OPERATION_PATTERN.test(key) || LEGACY_VIDEO_ID_PATTERN.test(key);
}

function encodeTimestamp(ms) {
    return Math.floor(ms / 1000).toString(36);
}

function decodeTimestamp(str) {
    return parseInt(str, 36) * 1000;
}

function packSyncEntry(operation, timestampMs) {
    return operation + ':' + encodeTimestamp(timestampMs);
}

function unpackSyncEntry(entry) {
    if (typeof entry !== 'string') {
        logWarn("Invalid sync entry (expected string, got " + typeof entry + ")");
        return { operation: null, timestamp: null };
    }
    const colonIndex = entry.indexOf(':');
    if (colonIndex === -1) {
        // v1 format: no timestamp embedded
        return { operation: entry, timestamp: null };
    }
    return {
        operation: entry.slice(0, colonIndex),
        timestamp: decodeTimestamp(entry.slice(colonIndex + 1))
    };
}

// Sync entry: an operation, optionally ':' and its time in base-36 seconds
const SYNC_ENTRY_PATTERN = /^([wn][A-Za-z0-9_-]{11})(?::([0-9a-zA-Z]+))?$/;

// Reads the watch history of a storage.sync snapshot strictly, for Force Pull: throws an Error naming
// the first problem rather than skip what it can't read. Valid is: SYNC_META_KEY absent (v1) or an
// object with version 1 or 2; batches vw_0 ... vw_N without a gap, each a list of SYNC_ENTRY_PATTERN
// strings whose timestamp is above 0. Returns {version, clearedAt, entries: [{operation, timestamp}]},
// entries in the batches' order, timestamp null when the entry has none.
function parseSyncHistory(items) {
    if (!items || typeof items !== 'object' || Array.isArray(items)) {
        throw new Error("sync storage returned no data");
    }
    const meta = items[SYNC_META_KEY];
    if (meta !== undefined && (!meta || typeof meta !== 'object' || Array.isArray(meta) || (meta.version !== 1 && meta.version !== 2))) {
        throw new Error("invalid " + SYNC_META_KEY + " in sync storage");
    }
    const version = meta ? meta.version : 1;
    const clearedAt = meta && isHistoryTimestamp(meta.clearedAt) ? meta.clearedAt : 0;

    const indexes = [];
    for (const key in items) {
        if (key === SYNC_META_KEY || key.indexOf(VIDEO_WATCH_KEY) !== 0) {
            continue;
        }
        const index = key.slice(VIDEO_WATCH_KEY.length);
        if (!/^(0|[1-9][0-9]*)$/.test(index)) {
            throw new Error("invalid watch history key in sync storage: " + key);
        }
        indexes.push(Number(index));
    }
    indexes.sort((a, b) => a - b);
    indexes.forEach((index, position) => {
        if (index !== position) {
            throw new Error("watch history batch " + VIDEO_WATCH_KEY + position + " missing in sync storage");
        }
    });

    const entries = [];
    for (const index of indexes) {
        const key = VIDEO_WATCH_KEY + index;
        const batch = items[key];
        if (!Array.isArray(batch)) {
            throw new Error("watch history batch " + key + " is not a list");
        }
        for (const entry of batch) {
            const match = typeof entry === 'string' ? SYNC_ENTRY_PATTERN.exec(entry) : null;
            if (!match) {
                throw new Error("invalid watch history entry in " + key + ": " + JSON.stringify(entry));
            }
            let timestamp = null;
            if (match[2] !== undefined) {
                timestamp = decodeTimestamp(match[2].toLowerCase());
                if (!isHistoryTimestamp(timestamp)) {
                    throw new Error("invalid watch history entry in " + key + ": " + JSON.stringify(entry));
                }
            }
            entries.push({ operation: match[1], timestamp });
        }
    }
    return { version, clearedAt, entries };
}

// Whether an operation from sync storage (syncedTimestamp null: sync has no real time for it) replaces
// the opposite operation in history: not when that one is newer, compared in whole seconds as sync
// stores them, and on a tie every device keeps "watched", so devices converge
function syncedOperationWins(history, videoOperation, syncedTimestamp) {
    const oppositeTimestamp = history[getOppositeOperation(videoOperation)];
    if (typeof oppositeTimestamp !== 'number') {
        return true;
    }
    if (syncedTimestamp === null) {
        return false;
    }
    const localSeconds = Math.floor(oppositeTimestamp / 1000);
    const syncedSeconds = Math.floor(syncedTimestamp / 1000);
    return !(localSeconds > syncedSeconds || (localSeconds === syncedSeconds && videoOperation[0] === 'n'));
}

// The history a sync snapshot (parseSyncHistory) gives on a device without history, as
// loadWatchedVideos() would store it: v2 entries keep their time (now for one without), v1 entries get
// now - their position (first in the batches = newest); a video's first operation stays unless the
// sync rule (syncedOperationWins) lets its opposite replace it
function buildHistoryFromSync(parsed, now) {
    const history = {};
    parsed.entries.forEach(({ operation, timestamp }, index) => {
        const synced = parsed.version >= 2 ? timestamp : null;
        const fallback = parsed.version >= 2 ? now : now - index;
        if (operation in history) {
            // listed twice: the newer time
            if (synced !== null && synced > history[operation]) {
                history[operation] = synced;
            }
            return;
        }
        if (!syncedOperationWins(history, operation, synced)) {
            return;
        }
        history[operation] = synced !== null ? synced : fallback;
        delete history[getOppositeOperation(operation)];
    });
    return history;
}

let brwsr;
try {
    brwsr = browser;
} catch (e) {
    if (e instanceof ReferenceError) {
        brwsr = chrome;
    }
}

let watchedVideos = {};

async function syncStorageGet(keys) {
    return new Promise((resolve) => {
        brwsr.storage.sync.get(keys, resolve);
    });
}
async function localStorageGet(keys) {
    return new Promise((resolve) => {
        brwsr.storage.local.get(keys, resolve);
    });
}

// Storage calls for the destructive actions: they reject when the browser reports an error
// (runtime.lastError) or a read returns nothing, where syncStorageGet() and localStorageGet() resolve
// to whatever they got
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

function storageRemoveStrict(areaName, keys) {
    return storageCallStrict(areaName, 'remove', keys);
}

// Bumped whenever this context learns that the watch history changed under it: another device's or
// context's write to sync storage, or a local reset (LOCAL_RESET_KEY). A load or a sync write that
// started before reads again rather than use what it read.
let historyGeneration = 0;
// LOCAL_RESET_KEY as this context last read it with the history, and the values it wrote itself
let lastSeenLocalReset;
const ownLocalResets = new Set();
// How often loadWatchedVideos() and writeWatchedVideos() start over when the history changes under them
const HISTORY_RETRIES = 3;

async function readLocalReset() {
    const items = await localStorageGet(LOCAL_RESET_KEY);
    return items ? items[LOCAL_RESET_KEY] : undefined;
}

// After the settings page removed or replaced this device's history: tells the other contexts
// (LOCAL_RESET_KEY), which drop what they have in memory. Rejects if the write fails.
async function writeLocalReset() {
    const value = Math.max(Date.now(), (lastSeenLocalReset || 0) + 1);
    ownLocalResets.add(value);
    lastSeenLocalReset = value;
    await storageSetStrict('local', { [LOCAL_RESET_KEY]: value });
}

// 'wVIDEO_ID' <-> 'nVIDEO_ID'
function getOppositeOperation(videoOperation) {
    return (videoOperation[0] === 'w' ? 'n' : 'w') + videoOperation.slice(1);
}

async function saveVideoOperation(videoOperation, now) {
    if (watchedVideos[videoOperation]) {
        return;
    }

    now = now || Date.now();

    watchedVideos[videoOperation] = now;
    brwsr.storage.local.set({[videoOperation]: now});

    const oppositeOperation = getOppositeOperation(videoOperation);
    delete watchedVideos[oppositeOperation];
    brwsr.storage.local.remove(oppositeOperation);
}

// Anything but a video id (a card without one, a page path segment) is refused: nothing is stored
async function watchVideo(videoId, now) {
    if (!isVideoId(videoId)) {
        return;
    }
    saveVideoOperation('w' + videoId, now);
}
function unwatchVideo(videoId, now) {
    if (!isVideoId(videoId)) {
        return;
    }
    saveVideoOperation('n' + videoId, now);
}

// Applies an operation coming from sync storage, unless this device has a newer opposite operation
// (e.g. a stale "watched" from another device must not revert a newer local "unwatched").
// syncedTimestamp is null when sync has no real timestamp (v1 or malformed entry) - such entries
// never override local state and are stored with fallbackTimestamp.
function mergeSyncedVideoOperation(videoOperation, syncedTimestamp, fallbackTimestamp) {
    if (!syncedOperationWins(watchedVideos, videoOperation, syncedTimestamp)) {
        return;
    }

    saveVideoOperation(videoOperation, syncedTimestamp !== null ? syncedTimestamp : fallbackTimestamp);
}

// Whether watchedVideos holds this device's whole watch history, read by loadWatchedVideos(). Pages
// that don't hide videos (watch, shorts) never load it, and their watchedVideos holds only the videos
// marked there: syncWatchedVideos() must load it first, or it replaces sync storage with those few.
let watchedVideosLoaded = false;
let watchedVideosLoading = null;

function ensureWatchedVideosLoaded() {
    if (watchedVideosLoaded) {
        return Promise.resolve();
    }
    if (!watchedVideosLoading) {
        watchedVideosLoading = loadWatchedVideos()
            .finally(() => {
                watchedVideosLoading = null;
            })
            .then(() => {
                if (!watchedVideosLoaded) {
                    throw new Error("Watch history not loaded, not syncing it");
                }
            });
    }
    return watchedVideosLoading;
}

// The last loadWatchedVideos() call: {generation it started at, promise}
let newestLoad = null;

// Resolves to whether the history was loaded: false when storage.local could not be read or the
// history kept changing, and watchedVideos is then what it was
function loadWatchedVideos() {
    const load = { generation: historyGeneration, promise: null };
    newestLoad = load;
    load.promise = readWatchedVideos(load);
    return load.promise;
}

async function readWatchedVideos(load) {
    let items, localItems;
    for (let attempt = 0; ; attempt++) {
        // what changes the history under this read makes it start over: a sync change this context
        // heard of (historyGeneration), or a local reset (LOCAL_RESET_KEY) between the two reads, after
        // which the sync snapshot may hold what was just deleted
        if (attempt > 0 && newestLoad !== load && newestLoad.generation === historyGeneration) {
            // a load that started after the change does the work
            return newestLoad.promise;
        }
        const generation = historyGeneration;
        const resetBefore = await readLocalReset();
        items = await syncStorageGet(null) || {};

        localItems = await new Promise(resolve => {
            brwsr.storage.local.get(null, items => {
                resolve(brwsr.runtime && brwsr.runtime.lastError ? undefined : items);
            });
        });
        if (!localItems) {
            // keep what this context has: an empty history must not be taken for this device's history
            logError({message: "Could not read the watch history from storage.local", stack: ""});
            return false;
        }
        if (generation === historyGeneration && localItems[LOCAL_RESET_KEY] === resetBefore) {
            break;
        }
        if (attempt >= HISTORY_RETRIES) {
            logWarn("Watch history kept changing while loading it, not loaded");
            return false;
        }
    }

    const batches = [];

    // Detect sync format version
    const meta = items[SYNC_META_KEY];
    const syncVersion = (meta && meta.version) || 1;

    for (const key in items) {
        if (key === SYNC_META_KEY) {
            continue;
        }
        if (key.indexOf(VIDEO_WATCH_KEY) !== 0) {
            continue;
        }
        const index = parseInt(key.slice(VIDEO_WATCH_KEY.length));

        const watchedBatch = items[key];
        if (!Array.isArray(watchedBatch)) {
            logWarn("Invalid watch history item: " + key);
            continue;
        }
        batches[index] = watchedBatch;
    }

    const operations = [];
    for (const batch of batches) {
        if (!batch) continue;
        operations.push(...batch);
    }

    // Until the first load, watchedVideos holds only the operations this context made itself. Keep
    // any that the read above came too early to see, but not one made before the history was last
    // reset (LOCAL_RESET_KEY, a time on this device's clock): the reset deleted it.
    const ownOperations = watchedVideosLoaded ? {} : watchedVideos;
    const localReset = typeof localItems[LOCAL_RESET_KEY] === 'number' ? localItems[LOCAL_RESET_KEY] : 0;
    watchedVideos = localItems;
    for (const key in ownOperations) {
        if (isVideoKey(key) && !(key in watchedVideos) && ownOperations[key] > localReset) {
            watchedVideos[key] = ownOperations[key];
            delete watchedVideos[getOppositeOperation(key)];
        }
    }
    watchedVideosLoaded = true;
    lastSeenLocalReset = localItems[LOCAL_RESET_KEY];

    const clearedAt = (meta && meta.clearedAt) || 0;
    const lastCleared = watchedVideos[CLEAR_SENTINEL_KEY] || 0;
    if (clearedAt > lastCleared) {
        // old-format ids too: they would be converted below and come back as new history
        const localVideoKeys = Object.keys(watchedVideos).filter(key => isVideoKey(key) || isLocalHistoryKey(key));
        for (const key of localVideoKeys) {
            delete watchedVideos[key];
        }
        brwsr.storage.local.remove(localVideoKeys);
        watchedVideos[CLEAR_SENTINEL_KEY] = clearedAt;
        brwsr.storage.local.set({ [CLEAR_SENTINEL_KEY]: clearedAt });
    }

    // Only valid operations come from sync: a packed entry read as v1, or anything else, must never
    // become a storage.local key
    if (syncVersion >= 2) {
        // v2: extract real timestamps from packed entries
        for (const entry of operations) {
            const { operation, timestamp } = unpackSyncEntry(entry);
            if (!isHistoryOperation(operation)) continue;
            // Malformed v2 entry without timestamp falls back to current time
            mergeSyncedVideoOperation(operation, isHistoryTimestamp(timestamp) ? timestamp : null, Date.now());
        }
    } else {
        // v1: assign synthetic timestamps preserving order (first in batches = newest). Entries are
        // unpacked too: v2 batches whose SYNC_META_KEY is gone are read as v1.
        const now = Date.now();
        for (const [index, entry] of operations.entries()) {
            const { operation } = unpackSyncEntry(entry);
            if (!isHistoryOperation(operation)) continue;
            mergeSyncedVideoOperation(operation, null, now - index);
        }
    }

    // old format
    const watchedVideoIds = Object.keys(watchedVideos).filter(key => key.length === 11);
    if (watchedVideoIds.length > 0) {
        for (const videoId of watchedVideoIds) {
            saveVideoOperation('w' + videoId, watchedVideos[videoId]);
        }
        brwsr.storage.local.remove(watchedVideoIds);

        if (syncInProgress) {
            // not awaited: the write in progress may be waiting for this load (it loads before it
            // writes when the history changed under it), and would then wait for itself
            syncWatchedVideos().catch(() => {});
        } else {
            await syncWatchedVideos();
            log("Synced old format watch history");
        }
    }
    return true;
}

// How many bytes watch history may take in sync storage: the quota less what the other keys (settings,
// channel exceptions) take now and SYNC_RESERVED_BYTES. A write over the quota fails as a whole, so
// history must leave them room.
function getSyncHistoryBudget(syncData) {
    const quota = (brwsr.storage.sync && brwsr.storage.sync.QUOTA_BYTES) || SYNC_QUOTA_BYTES;
    let otherBytes = 0;
    for (const key in syncData) {
        if (key.indexOf(VIDEO_WATCH_KEY) !== 0) {
            otherBytes += syncItemBytes(key, syncData[key]);
        }
    }
    return quota - otherBytes - SYNC_RESERVED_BYTES;
}

// A sync batch's JSON ({"vw_N":[...]}) must stay under storage.sync's 8192-byte item limit; 8000
// leaves some margin
const SYNC_BATCH_MAX_CHARS = 8000;

// Splits the watch history (operations sorted newest first) into sync batches, keeping the whole
// history within historyBudget. Returns { batches, droppedCount }: batches holds SYNC_META_KEY and
// vw_0, vw_1, ...; droppedCount is how many older operations didn't fit.
//
// Sizes are the lengths of the JSON an entry adds, kept as running totals, so this is linear in the
// history (#172). They are exactly the lengths of JSON.stringify({[batchKey]: batch}) and
// JSON.stringify({...batches, [batchKey]: batch}) that this check measured before. Two quirks are
// kept on purpose so the batches stay the same: an entry is measured as part of the current batch
// even when the 8000 limit then moves it into a new one, and the meta item is measured as written
// here, without clearedAt.
function buildSyncBatches(sortedVideoOperations, timestamps, historyBudget) {
    const batches = { [SYNC_META_KEY]: { version: SYNC_FORMAT_VERSION } };
    // the JSON of the finished items without the object's braces: "key":value, joined by commas
    let finishedChars = JSON.stringify(batches).length - 2;
    let batchKey = VIDEO_WATCH_KEY + 0;
    let batchKeyChars = JSON.stringify(batchKey).length;
    let currentBatch = [];
    let currentBatchChars = 2; // []
    let batchCount = 0;
    let droppedCount = 0;

    for (let i = 0; i < sortedVideoOperations.length; i++) {
        const videoOperation = sortedVideoOperations[i];
        const packedEntry = packSyncEntry(videoOperation, timestamps[videoOperation]);
        const entryChars = JSON.stringify(packedEntry).length;
        // a comma before the entry unless it's the first in the batch
        const potentialBatchChars = currentBatchChars + (currentBatch.length > 0 ? 1 : 0) + entryChars;

        // {...batches, "vw_N":[...]}: braces, the finished items, a comma, the key, a colon, the batch
        if (2 + finishedChars + 1 + batchKeyChars + 1 + potentialBatchChars > historyBudget) {
            // quota exhausted, count remaining as dropped
            droppedCount = sortedVideoOperations.length - i;
            break;
        }

        // {"vw_N":[...]}: braces, the key, a colon, the batch
        if (2 + batchKeyChars + 1 + potentialBatchChars >= SYNC_BATCH_MAX_CHARS) {
            batches[batchKey] = currentBatch;
            finishedChars += 1 + batchKeyChars + 1 + currentBatchChars;
            batchCount++;
            batchKey = VIDEO_WATCH_KEY + batchCount;
            batchKeyChars = JSON.stringify(batchKey).length;
            currentBatch = [];
            currentBatchChars = 2;
        }

        currentBatchChars += (currentBatch.length > 0 ? 1 : 0) + entryChars;
        currentBatch.push(packedEntry);
    }
    if (currentBatch.length > 0) {
        batches[batchKey] = currentBatch;
    }

    return { batches, droppedCount };
}

let lastSyncUpdate = Date.now();
let saveTimeout;
let lastSyncError = null;

// What this context last wrote to each watch history key of storage.sync, as JSON, and the old batch
// keys that write removed, so the storage.onChanged listener can tell its own writes from other
// devices' (#172)
let ownSyncWrites = {};
let ownSyncRemovals = new Set();

// The syncWatchedVideos() write in progress, and the call queued behind it
let syncInProgress = null;
let syncQueued = null;
// syncWatchedVideos() calls so far, and how many had been made when the last write read the history
let syncRequests = 0;
let syncRequestsAtRead = 0;

// Writes the watch history to storage.sync. Calls are throttled (WATCHED_SYNC_THROTTLE), and a call
// made while a write is in progress doesn't start another one: "Mark all as watched" calls this once
// per video in the same tick (#172). Such calls share one promise that waits for the write in
// progress and then syncs again only if a call came in after that write read the history.
function syncWatchedVideos() {
    if (!watchedVideosLoaded) {
        return ensureWatchedVideosLoaded().then(() => syncWatchedVideos());
    }

    syncRequests++;
    if (syncInProgress) {
        if (!syncQueued) {
            const historyChanged = () => {
                syncQueued = null;
                return syncRequests > syncRequestsAtRead;
            };
            syncQueued = syncInProgress.then(
                count => historyChanged() ? syncWatchedVideos() : count,
                error => {
                    if (historyChanged()) {
                        return syncWatchedVideos();
                    }
                    throw error;
                }
            );
        }
        return syncQueued;
    }

    if (Date.now() - lastSyncUpdate < WATCHED_SYNC_THROTTLE) {
        clearTimeout(saveTimeout);
        saveTimeout = setTimeout(syncWatchedVideos, WATCHED_SYNC_THROTTLE - (Date.now() - lastSyncUpdate));
        return Promise.resolve();
    }

    syncInProgress = (async () => {
        try {
            return await writeWatchedVideos();
        } finally {
            syncInProgress = null;
        }
    })();
    return syncInProgress;
}

async function writeWatchedVideos() {
    let existingSyncData;
    for (let attempt = 0; ; attempt++) {
        const generation = historyGeneration;
        // Get existing keys: the other keys' size sets the room left for history, and stale batch keys
        // are cleaned up after the write
        existingSyncData = await syncStorageGet(null) || {};
        const localReset = await readLocalReset();

        // The history in memory is out of date when it changed under this write (another context's
        // write to sync, a reset of local history), and it must not be written next to a clear
        // (SYNC_META_KEY's clearedAt) that this context hasn't applied: load first, which applies it
        const existingMeta = existingSyncData[SYNC_META_KEY];
        const unappliedClear = existingMeta && existingMeta.clearedAt > (watchedVideos[CLEAR_SENTINEL_KEY] || 0);
        if (generation === historyGeneration && localReset === lastSeenLocalReset && !unappliedClear) {
            break;
        }
        if (attempt >= HISTORY_RETRIES) {
            const error = new Error("Watch history changed while syncing it, not synced");
            lastSyncError = error.message;
            throw error;
        }
        await loadWatchedVideos();
    }
    const historyBudget = getSyncHistoryBudget(existingSyncData);
    syncRequestsAtRead = syncRequests;

    const sortedVideoOperations = (
        Object.keys(watchedVideos)
            .filter(key => isVideoKey(key) && typeof watchedVideos[key] === 'number')
            .sort((key1, key2) => watchedVideos[key2] - watchedVideos[key1])
    );
    const { batches, droppedCount } = buildSyncBatches(sortedVideoOperations, watchedVideos, historyBudget);

    try {
        const existingBatchKeys = Object.keys(existingSyncData)
            .filter(key => key.indexOf(VIDEO_WATCH_KEY) === 0);

        // only a clear this context has applied (checked above)
        const existingMeta = existingSyncData[SYNC_META_KEY];
        if (existingMeta && existingMeta.clearedAt) {
            batches[SYNC_META_KEY].clearedAt = existingMeta.clearedAt;
        }

        // Old batch keys this write doesn't replace are emptied in it: with history's room set by the
        // other keys, there may be fewer batches than before, and the old content of the rest must not
        // count against the quota while the write is checked. They're removed after it.
        const newBatchKeys = Object.keys(batches);
        const keysToRemove = existingBatchKeys.filter(key => key !== SYNC_META_KEY && !newBatchKeys.includes(key));
        const written = { ...batches };
        for (const key of keysToRemove) {
            written[key] = [];
        }

        // Recorded before the write: browsers may fire storage.onChanged before its callback
        ownSyncWrites = {};
        for (const key in written) {
            ownSyncWrites[key] = JSON.stringify(written[key]);
        }
        ownSyncRemovals = new Set(keysToRemove);

        // Write new batches
        await new Promise((resolve, reject) => {
            brwsr.storage.sync.set(written, () => {
                if (brwsr.runtime.lastError) {
                    reject(new Error(brwsr.runtime.lastError.message));
                } else {
                    resolve();
                }
            });
        });

        // Remove old batch keys that are no longer needed (preserve vw_meta)
        if (keysToRemove.length > 0) {
            await new Promise((resolve, reject) => {
                brwsr.storage.sync.remove(keysToRemove, () => {
                    if (brwsr.runtime.lastError) {
                        reject(new Error(brwsr.runtime.lastError.message));
                    } else {
                        resolve();
                    }
                });
            });
        }

        lastSyncUpdate = Date.now();
        lastSyncError = null;
    }
    catch (error) {
        // a change that matches a failed write is not ours to skip
        ownSyncWrites = {};
        ownSyncRemovals = new Set();
        lastSyncError = error.message;
        logError({message: "Sync failed: " + error.message, stack: error?.stack || ""});
        throw error;
    }

    const syncedCount = Object.values(batches)
        .filter(v => Array.isArray(v))
        .reduce((acc, batch) => acc + batch.length, 0);

    if (droppedCount > 0) {
        logWarn("Sync quota full: " + droppedCount + " older videos not synced");
    }

    return syncedCount;
}

// Explains why this device has more videos than sync storage, or returns null when it doesn't
function getSyncCountWarning(localVideoCount, syncVideoCount, syncBytes) {
    if (localVideoCount <= syncVideoCount) {
        return null;
    }

    const notSynced = localVideoCount - syncVideoCount;
    if (syncBytes >= SYNC_QUOTA_NEARLY_FULL_BYTES) {
        return msgCount("sync_warningQuota", notSynced);
    }

    return msgCount("sync_warningNotSyncedYet", notSynced);
}

// What sync storage and this device hold, for the settings page's Sync Diagnostics and the toolbar
// popup (#308). Videos in sync and in local count operations (watched and unwatched), as they are
// compared with each other; watchedCount is the videos stored as watched on this device.
async function getSyncDiagnostics() {
    const syncData = await syncStorageGet(null);
    const syncBytes = JSON.stringify(syncData).length;

    // vw_* batches of packed entries
    let syncVideoCount = 0;
    for (const key of Object.keys(syncData || {})) {
        if (key.indexOf(VIDEO_WATCH_KEY) === 0 && Array.isArray(syncData[key])) {
            syncVideoCount += syncData[key].length;
        }
    }

    // w* or n* keys of 12 characters
    const localData = await localStorageGet(null);
    const localKeys = Object.keys(localData || {})
        .filter(key => key.length === 12 && (key[0] === 'w' || key[0] === 'n'));
    const localVideoCount = localKeys.length;
    const watchedCount = localKeys.filter(key => key[0] === 'w').length;

    return {
        syncBytes,
        syncVideoCount,
        localVideoCount,
        watchedCount,
        notSynced: Math.max(0, localVideoCount - syncVideoCount),
        quotaFull: syncBytes >= SYNC_QUOTA_NEARLY_FULL_BYTES,
        warning: getSyncCountWarning(localVideoCount, syncVideoCount, syncBytes),
    };
}

// Removes the `count` oldest videos (a whole number from 1 to CLEAR_OLDEST_MAX) from storage.local,
// then from memory and sync storage. Rejects, changing nothing, for any other count or when
// storage.local can't remove them.
async function clearOldestVideos(count) {
    if (!Number.isInteger(count) || count < 1 || count > CLEAR_OLDEST_MAX) {
        throw new Error("The number of videos to clear must be a whole number from 1 to " + CLEAR_OLDEST_MAX);
    }

    const sortedByAge = Object.keys(watchedVideos)
        .filter(key => isVideoKey(key) && typeof watchedVideos[key] === 'number')
        .sort((a, b) => watchedVideos[a] - watchedVideos[b]);  // Oldest first

    const toRemove = sortedByAge.slice(0, count);

    // Remove from local storage first: if that fails, memory and sync keep them
    await storageRemoveStrict('local', toRemove);

    for (const key of toRemove) {
        delete watchedVideos[key];
    }

    // Sync the changes
    await syncWatchedVideos();

    return toRemove.length;
}

// Whether a storage.sync change needs the watch history reloaded: it must touch the history (batches or
// SYNC_META_KEY, not settings or channel exceptions), and not be just this context's own last write,
// which already matches watchedVideos (#172). Another device's write (#271) or a clear from the
// settings page always reloads: a clear newer than this context has applied does even when it looks
// like our own write, because syncWatchedVideos() copies clearedAt from sync storage into what it writes.
function isWatchHistoryChange(changes) {
    const historyKeys = Object.keys(changes).filter(key => key.indexOf(VIDEO_WATCH_KEY) === 0);
    if (historyKeys.length === 0) {
        return false;
    }

    const meta = changes[SYNC_META_KEY] && changes[SYNC_META_KEY].newValue;
    if (meta && meta.clearedAt && meta.clearedAt > (watchedVideos[CLEAR_SENTINEL_KEY] || 0)) {
        return true;
    }

    return historyKeys.some(key => {
        const newValue = changes[key].newValue;
        if (newValue === undefined) {
            return !ownSyncRemovals.has(key);
        }
        return JSON.stringify(newValue) !== ownSyncWrites[key];
    });
}

// Called once the watch history was reloaded after a change from another tab, another device or the
// settings page (a history clear)
const watchHistoryReloadedCallbacks = [];

function reloadWatchHistory() {
    return loadWatchedVideos().then(() => watchHistoryReloadedCallbacks.forEach(callback => callback()));
}

// Another context reset this device's history (LOCAL_RESET_KEY): what this one has in memory, and a
// sync it has scheduled, would put deleted videos back
function onLocalReset(changes) {
    const change = changes[LOCAL_RESET_KEY];
    if (!change || change.newValue === undefined || ownLocalResets.has(change.newValue) || change.newValue === lastSeenLocalReset) {
        return;
    }
    historyGeneration++;
    clearTimeout(saveTimeout);
    if (watchedVideosLoaded) {
        reloadWatchHistory();
    } else {
        // the operations made here before the reset: the next load would keep them
        for (const key of Object.keys(watchedVideos)) {
            if (isVideoKey(key) || isLocalHistoryKey(key)) {
                delete watchedVideos[key];
            }
        }
    }
}

brwsr.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local') {
        onLocalReset(changes);
        return;
    }
    if (areaName !== 'sync' || !isWatchHistoryChange(changes)) {
        return;
    }

    historyGeneration++;
    reloadWatchHistory();
});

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
