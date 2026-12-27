// The watch history's format and the rules for merging it (#271, #326). Only data in and data out: no
// DOM, no storage, no logging. Loaded by the content scripts, the settings page and the popup before
// common.js, and by the background before historyWriter.js.
//
// A history is a flat object {"w" or "n" + video id: time in ms}: watched or marked unwatched, never
// both for one video. storage.local keeps it as those same keys, storage.sync in batches (vw_0, vw_1, …)
// of packed entries next to SYNC_META_KEY.

const VIDEO_WATCH_KEY = "vw_";
// Sync format v2: embed real timestamps in sync entries
const SYNC_FORMAT_VERSION = 2;
const SYNC_META_KEY = "vw_meta";

// The keys of storage.local below must not be 11 or 12 characters long: those are the history's
// (isHistoryOperation, and video ids as old versions stored them).

// The newest clear of the history this device has seen (SYNC_META_KEY's clearedAt)
const CLEAR_SENTINEL_KEY = "vw_last_cleared";
// Set to a new value after the history was removed or replaced (Clear, Force Pull): every tab then
// drops the history it has in memory and reads it again
const LOCAL_RESET_KEY = "vw_local_reset";
// Set to a new value (newDirtyMark) with every recorded operation: not yet covered by a pass of the writer
const HISTORY_DIRTY_KEY = "vw_dirty";
// What the writer (pages/historyWriter.js) has to remember when the browser stops the background
const HISTORY_WRITER_KEY = "history.writer";

// Messages to the writer: {action: HISTORY_ACTION, command, …}
const HISTORY_ACTION = "ybs-history";

// The most videos Clear Oldest removes at once
const CLEAR_OLDEST_MAX = 5000;

// browser.storage.sync total quota (same in Chrome and Firefox)
const SYNC_QUOTA_BYTES = 102400;
// The most the title patterns (#70) may take in the settings item in sync storage, as UTF-8 bytes of
// the JSON string (a backslash counts twice)
const MAX_TITLE_PATTERNS_BYTES = 1024;
// Room the history keeps free on top of what the other keys take: the channel exception list
// may still grow to its cap (MAX_CHANNEL_EXCEPTIONS_BYTES in channelExceptions.js), the title patterns
// to theirs, plus some slack for the other settings to grow
const SYNC_RESERVED_BYTES = 1024 + MAX_TITLE_PATTERNS_BYTES + 512;
// The history fills the quota up to that reserve, so sync storage above
// this threshold means older videos were dropped because of the quota
const SYNC_QUOTA_NEARLY_FULL_BYTES = SYNC_QUOTA_BYTES * 0.95;

// --- Sizes ---

// Length of a string in UTF-8 bytes (TextEncoder isn't available everywhere this runs)
function utf8ByteLength(text) {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
        let code = text.charCodeAt(i);
        if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xD800 && code <= 0xDBFF && (text.charCodeAt(i + 1) & 0xFC00) === 0xDC00) {
            // a surrogate pair: one 4-byte character
            bytes += 4;
            i++;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

// The bytes a storage.sync item counts against the quota, measured as Chrome does: the key's length
// plus the length of the value as JSON, both in UTF-8. Chrome's JSON escapes <, U+2028 and U+2029
// (\u003C), six bytes each.
function syncItemBytes(key, value) {
    const json = JSON.stringify(value).replace(/[<\u2028\u2029]/g, "\\u0000");
    return utf8ByteLength(key) + utf8ByteLength(json);
}

// --- Operations and their times ---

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

// The operation an item of storage.local or of an import file stands for, or null: an operation, or a
// video id as old versions stored it, with a valid time
function operationOfItem(key, value) {
    if (!isHistoryTimestamp(value)) {
        return null;
    }
    return isHistoryOperation(key) ? key : isVideoId(key) ? 'w' + key : null;
}

// 'wVIDEO_ID' <-> 'nVIDEO_ID'
function getOppositeOperation(videoOperation) {
    return (videoOperation[0] === 'w' ? 'n' : 'w') + videoOperation.slice(1);
}

function toSeconds(ms) {
    return Math.floor(ms / 1000);
}

function nextSecond(ms) {
    return (toSeconds(ms) + 1) * 1000;
}

// The one rule for every merge, for two operations of the same video, {op: 'w' or 'n', ts: ms, or null
// without a time}: above 0 when a wins, below 0 when b does, 0 when neither replaces the other. The
// later second wins (sync keeps whole seconds), in the same second "watched", so that all devices
// agree; of two equal operations the later time is kept. One without a time never replaces another.
function compareOperations(a, b) {
    if (a.ts === null || b.ts === null) {
        return (a.ts === null ? 0 : 1) - (b.ts === null ? 0 : 1);
    }
    const seconds = toSeconds(a.ts) - toSeconds(b.ts);
    if (seconds !== 0) {
        return seconds;
    }
    if (a.op !== b.op) {
        return a.op === 'w' ? 1 : -1;
    }
    return a.ts - b.ts;
}

// What a history has for the operation's video: 'w…', 'n…' or null
function knownOperation(history, videoOperation) {
    if (history[videoOperation] !== undefined) {
        return videoOperation;
    }
    const opposite = getOppositeOperation(videoOperation);
    return history[opposite] !== undefined ? opposite : null;
}

// Takes an operation into a history if it wins over what that has for the video (compareOperations).
// An operation without a time (timestamp null) is taken only for a video the history doesn't have,
// with fallbackTimestamp. Returns whether the history changed.
function mergeOperation(history, videoOperation, timestamp, fallbackTimestamp) {
    const known = knownOperation(history, videoOperation);
    if (known !== null && compareOperations({ op: videoOperation[0], ts: timestamp }, { op: known[0], ts: history[known] }) <= 0) {
        return false;
    }
    if (known !== null && known !== videoOperation) {
        delete history[known];
    }
    history[videoOperation] = timestamp !== null ? timestamp : fallbackTimestamp;
    return true;
}

// Whether a clear at clearedAt (0: there was none) removed an operation of this time (null: none). A
// clear is a lower bound: only what is from a later second stays.
function isCovered(timestamp, clearedAt) {
    return clearedAt > 0 && (timestamp === null || toSeconds(timestamp) <= toSeconds(clearedAt));
}

function newestClear(...times) {
    return Math.max(0, ...times.filter(isHistoryTimestamp));
}

// The time a user's operation gets, now or as given: late enough to win over what this device knows, a
// time in the future (another device's fast clock) included: the opposite operation in history and the
// newest clear.
function timeToWin(videoOperation, now, history, clearedAt) {
    let time = now;
    const opposite = history[getOppositeOperation(videoOperation)];
    if (opposite !== undefined) {
        // in the same second "watched" wins, "unwatched" needs the next one
        time = Math.max(time, videoOperation[0] === 'w' ? opposite : nextSecond(opposite));
    }
    return clearedAt > 0 ? Math.max(time, nextSecond(clearedAt)) : time;
}

// The time makes the value unique in practice, the random part also between two tabs in one millisecond
function newDirtyMark() {
    return Date.now() + "-" + Math.random().toString(36).slice(2);
}

// --- storage.local ---

// The history in a storage.local snapshot: each video's winning operation, without what a clear up to
// clearedAt covers
function readLocalHistory(items, clearedAt = newestClear(items[CLEAR_SENTINEL_KEY])) {
    const history = {};
    for (const key of Object.keys(items)) {
        const operation = operationOfItem(key, items[key]);
        if (operation !== null && !isCovered(items[key], clearedAt)) {
            mergeOperation(history, operation, items[key]);
        }
    }
    return history;
}

// --- storage.sync ---

function encodeTimestamp(ms) {
    return toSeconds(ms).toString(36);
}

function decodeTimestamp(str) {
    return parseInt(str, 36) * 1000;
}

function packSyncEntry(operation, timestampMs) {
    return operation + ':' + encodeTimestamp(timestampMs);
}

function unpackSyncEntry(entry) {
    if (typeof entry !== 'string') {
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

// The watch history's keys in a storage.sync snapshot
function syncHistoryKeys(items) {
    return Object.keys(items).filter(key => key.indexOf(VIDEO_WATCH_KEY) === 0);
}

// The watch history of a storage.sync snapshot, for merging: what isn't valid is skipped. A packed time
// counts whatever SYNC_META_KEY says. {version, clearedAt, entries: [{operation, timestamp or null}],
// batches: {key: value} as they are}. Throws for a version newer than this one knows.
function readSyncHistory(items) {
    const meta = items[SYNC_META_KEY];
    const version = meta && typeof meta === 'object' && typeof meta.version === 'number' ? meta.version : 1;
    if (version > SYNC_FORMAT_VERSION) {
        throw new Error("sync storage holds watch history of a newer version of the extension");
    }
    const batches = {};
    const indexOf = key => parseInt(key.slice(VIDEO_WATCH_KEY.length), 10);
    for (const key of syncHistoryKeys(items).sort((a, b) => indexOf(a) - indexOf(b))) {
        if (key !== SYNC_META_KEY) {
            batches[key] = items[key];
        }
    }
    const entries = [];
    for (const key in batches) {
        for (const entry of Array.isArray(batches[key]) ? batches[key] : []) {
            const { operation, timestamp } = unpackSyncEntry(entry);
            if (isHistoryOperation(operation)) {
                entries.push({ operation, timestamp: isHistoryTimestamp(timestamp) ? timestamp : null });
            }
        }
    }
    return { version, clearedAt: newestClear(meta && meta.clearedAt), entries, batches };
}

// Merges what readSyncHistory() or parseSyncHistory() gave into a history. Entries without a time get
// the time now, those of a v1 history now less their position (the first in the batches is the newest).
// They go last: one with a time wins over them wherever it is in the batches.
function mergeSyncEntries(history, { version, entries }, clearedAt, now) {
    const withoutTime = [];
    entries.forEach(({ operation, timestamp }, index) => {
        if (isCovered(timestamp, clearedAt)) {
            return;
        }
        if (timestamp === null) {
            withoutTime.push({ operation, fallback: version >= SYNC_FORMAT_VERSION ? now : now - index });
        } else {
            mergeOperation(history, operation, timestamp);
        }
    });
    for (const { operation, fallback } of withoutTime) {
        mergeOperation(history, operation, null, fallback);
    }
    return history;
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

// How many bytes watch history may take in sync storage: the quota less what the other keys (settings,
// channel exceptions) take now and SYNC_RESERVED_BYTES. A write over the quota fails as a whole, so
// history must leave them room.
function getSyncHistoryBudget(syncData, quota = SYNC_QUOTA_BYTES) {
    let otherBytes = 0;
    for (const key in syncData) {
        if (key.indexOf(VIDEO_WATCH_KEY) !== 0) {
            otherBytes += syncItemBytes(key, syncData[key]);
        }
    }
    return quota - otherBytes - SYNC_RESERVED_BYTES;
}

// The operations of a history, the newest first: by whole second, then by video id, so that every
// device puts them in the same order and leaves out the same ones when they don't all fit
function sortNewestFirst(history) {
    return Object.keys(history)
        .map(operation => ({ operation, seconds: toSeconds(history[operation]), videoId: operation.slice(1) }))
        .sort((a, b) => b.seconds - a.seconds || (a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0))
        .map(entry => entry.operation);
}

// A sync batch's JSON ({"vw_N":[...]}) must stay under storage.sync's 8192-byte item limit; 8000
// leaves some margin
const SYNC_BATCH_MAX_CHARS = 8000;

// Splits the watch history (operations sorted newest first) into sync batches, keeping the whole
// history within historyBudget. Returns { batches, droppedCount }: batches holds SYNC_META_KEY (meta) and
// vw_0, vw_1, ...; droppedCount is how many older operations didn't fit.
//
// Sizes are the lengths of the JSON an entry adds, kept as running totals, so this is linear in the
// history (#172). They are exactly the lengths of JSON.stringify({[batchKey]: batch}) and
// JSON.stringify({...batches, [batchKey]: batch}). One quirk is kept on purpose so the batches stay
// the same: an entry is measured as part of the current batch even when the 8000 limit then moves it
// into a new one.
function buildSyncBatches(sortedVideoOperations, timestamps, historyBudget, meta = { version: SYNC_FORMAT_VERSION }) {
    const batches = { [SYNC_META_KEY]: meta };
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

// The entries of sync batches (buildSyncBatches(), or a storage.sync snapshot), in their order
function syncEntriesOf(batches) {
    return syncHistoryKeys(batches).flatMap(key => Array.isArray(batches[key]) ? batches[key] : []);
}

// How many operations of a history another one (synced) lacks: it doesn't know the video, or has an
// older or losing operation for it. In whole seconds, as sync storage keeps them.
function countNotHeld(history, synced) {
    return Object.keys(history).filter(operation => {
        const known = knownOperation(synced, operation);
        return known === null || compareOperations({ op: operation[0], ts: toSeconds(history[operation]) * 1000 },
            { op: known[0], ts: synced[known] }) > 0;
    }).length;
}

// Whether a storage.sync snapshot already holds what buildSyncBatches() made: the same entries, however
// they are split into batches, the same clear and version, and no empty, missing or invalid batch
function isSyncUpToDate(items, batches) {
    const held = syncHistoryKeys(items).filter(key => key !== SYNC_META_KEY);
    const wantedMeta = batches[SYNC_META_KEY];
    const meta = items[SYNC_META_KEY];
    const wanted = new Set(syncEntriesOf(batches));
    if (wanted.size === 0 && held.length === 0 && meta === undefined && !wantedMeta.clearedAt) {
        // nothing to say: sync storage of a new device isn't touched before it has something to add
        return true;
    }
    if (!meta || meta.version !== wantedMeta.version || meta.clearedAt !== wantedMeta.clearedAt) {
        return false;
    }
    if (!held.every((key, index) => Array.isArray(items[VIDEO_WATCH_KEY + index]) && items[VIDEO_WATCH_KEY + index].length > 0)) {
        return false;
    }
    const entries = syncEntriesOf(items);
    return entries.length === wanted.size && new Set(entries).size === wanted.size && entries.every(entry => wanted.has(entry));
}
