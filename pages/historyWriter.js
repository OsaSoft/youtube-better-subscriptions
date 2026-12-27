// The one writer of the watch history: only this script, in the background, writes the history to
// storage.sync, and only it removes operations from storage.local. Pages record the user's marks in
// storage.local (common.js) and send commands. Loaded before background.js, after historyCore.js.
//
// A pass reads both stores, merges them (compareOperations, isCovered), brings storage.local in line and
// then storage.sync, and reads that back. It writes only what differs, so running one too many does
// nothing. The browser may stop the background at any point: what has to survive is in storage.local,
// the marks with HISTORY_DIRTY_KEY and this script's state under HISTORY_WRITER_KEY.

// background.js has the usual "brwsr", in the same scope
const writerApi = typeof browser !== "undefined" ? browser : chrome;

// A pass starts this long after the last thing that asked for one, or at most PASS_MAX_WAIT after the
// first: a change from another device can arrive in several events
const PASS_DELAY = 250;
const PASS_MAX_WAIT = 1500;
// and this long after the last write. With one set() a pass, that is 1,200 writes an hour at most.
const PASS_WRITE_INTERVAL = 3000;
// The most calls of storage.sync.set() and remove() together. Chrome allows 120 a minute and 1,800 an
// hour of each, for all of the extension.
const SYNC_CALLS_PER_MINUTE = 90;
const SYNC_CALLS_PER_HOUR = 1500;
const MINUTE = 60 * 1000;
// Waiting time after the 1st, 2nd, … failed pass in a row, and up to 20 % more
const RETRY_DELAYS = [5, 15, 30, 60, 120, 300].map(seconds => seconds * 1000);
// How often a pass starts over when storage.sync isn't what it wrote (another device's change)
const PASS_ATTEMPTS = 5;
// Exists while something is left to do: starts the background again if the browser stopped it
const HISTORY_ALARM = "history.pending";

// How many times this script asked storage to change
let storageChanges = 0;

// Rejects when the browser reports an error, or when a read brings nothing: that is not an empty store
function callStorage(areaName, method, arg) {
    if (method !== "get") {
        storageChanges++;
    }
    return new Promise((resolve, reject) => {
        writerApi.storage[areaName][method](arg, result => {
            const error = writerApi.runtime.lastError;
            if (error) {
                reject(new Error(error.message || String(error)));
            } else if (method === "get" && (!result || typeof result !== "object")) {
                reject(new Error("storage." + areaName + " returned no data"));
            } else {
                resolve(result);
            }
        });
    });
}

function logWriterProblem(error) {
    console.warn("[YT-Better-Subs] Watch history: " + error.message);
}

// --- State ---

const INITIAL_WRITER_STATE = {
    // the HISTORY_DIRTY_KEY covered by the last pass that ended well
    synced: null,
    // whether this device's history has been in storage.sync: if that is empty later, it was cleared
    published: false,
    // the user cleared storage.sync: it stays empty until the next mark or Force Sync
    paused: false,
    // the user cleared storage.local only: it stays empty until a YouTube page loads the history, or the
    // next mark or command
    localCleared: false,
    // why the last pass failed, {message, at, postponed: whether it only waits for the write limits}
    error: null,
    failures: 0,
    // when a pass may write to storage.sync again after a failure, or 0
    retryAt: 0,
    // {minute: calls of storage.sync.set() and remove()} of the last hour
    calls: {},
};
// null until it was read
let writerState = null;
let storedWriterState = null; // as JSON
// HISTORY_DIRTY_KEY as this script last saw it, and how often a change event brought a new one: that one
// is newer than what a read under way will answer
let dirtyMark = null;
let dirtyChanges = 0;

async function readLocal(keys) {
    const changesBefore = dirtyChanges;
    const items = await callStorage("local", "get", keys);
    if (dirtyChanges === changesBefore) {
        dirtyMark = items[HISTORY_DIRTY_KEY] ?? null;
    }
    return items;
}

async function loadWriterState() {
    if (writerState !== null) {
        return;
    }
    const items = await readLocal([HISTORY_WRITER_KEY, HISTORY_DIRTY_KEY]);
    const stored = items[HISTORY_WRITER_KEY];
    writerState = { ...INITIAL_WRITER_STATE, ...(stored && typeof stored === "object" ? stored : {}) };
    storedWriterState = JSON.stringify(writerState);
}

// Stores the state with these changes, if there are any, and other items in the same write
async function saveWriterState(changes, items = {}) {
    Object.assign(writerState, changes);
    const json = JSON.stringify(writerState);
    const written = json === storedWriterState ? items : { ...items, [HISTORY_WRITER_KEY]: writerState };
    if (Object.keys(written).length > 0) {
        await callStorage("local", "set", written);
        storedWriterState = json;
    }
}

// --- Writing storage.local ---

// The history this script is writing to storage.local: key -> {from, to}, the value it saw there and
// the one it writes (undefined: none)
const localWrites = new Map();

async function setLocalHistory(local, operations, items = {}) {
    for (const key of Object.keys(operations)) {
        localWrites.set(key, { from: local[key], to: operations[key] });
    }
    await callStorage("local", "set", { ...items, ...operations });
}

// Removes keys, but not one whose value is no longer the one in the snapshot: it was recorded since
async function removeLocalHistory(local, keys) {
    if (keys.length === 0) {
        return;
    }
    const current = await callStorage("local", "get", keys);
    const unchanged = keys.filter(key => current[key] === local[key]);
    if (unchanged.length > 0) {
        unchanged.forEach(key => localWrites.set(key, { from: local[key], to: undefined }));
        await callStorage("local", "remove", unchanged);
    }
}

// A page may still record an operation under the same key between this script's last look and its
// write. The change event shows the value that was replaced: it goes back.
function restoreOverwritten(changes) {
    const restored = {};
    for (const key of Object.keys(changes)) {
        const write = localWrites.get(key);
        const { oldValue, newValue } = changes[key];
        if (!write || newValue !== write.to) {
            continue;
        }
        localWrites.delete(key);
        if (oldValue !== write.from && isHistoryTimestamp(oldValue) && (newValue === undefined || oldValue > newValue)) {
            restored[key] = oldValue;
        }
    }
    if (Object.keys(restored).length > 0) {
        callStorage("local", "set", { ...restored, [HISTORY_DIRTY_KEY]: newDirtyMark() }).catch(logWriterProblem);
    }
}

// Brings storage.local from the snapshot this script read to history, with one set and then one remove,
// so that at no point a video has no state. What isn't a history item it understands (a video id as key
// whose value is no time) is left alone; of an operation without a valid time that goes only when there
// is something valid instead, after a clear, or with removeAll.
async function writeLocalHistory(local, history, { clearedAt = 0, removeAll = false } = {}) {
    const changed = {};
    for (const operation of Object.keys(history)) {
        if (local[operation] !== history[operation]) {
            changed[operation] = history[operation];
        }
    }
    const items = clearedAt > 0 && local[CLEAR_SENTINEL_KEY] !== clearedAt ? { [CLEAR_SENTINEL_KEY]: clearedAt } : {};
    if (Object.keys(changed).length > 0 || Object.keys(items).length > 0) {
        await setLocalHistory(local, changed, items);
    }
    await removeLocalHistory(local, Object.keys(local).filter(key => !(key in history) && (operationOfItem(key, local[key]) !== null
        || (isHistoryOperation(key) && (removeAll || clearedAt > 0 || knownOperation(history, key) !== null)))));
}

// --- Writing storage.sync ---

// A write the limits don't allow yet, or one that waits after a failure. Nothing was written.
class PostponedError extends Error {
    constructor(retryAt, reason = "too many writes to sync storage") {
        super(reason + ", wait " + Math.ceil((retryAt - Date.now()) / 1000) + " s");
        this.retryAt = retryAt;
    }
}

// The counters with this many calls more. Throws PostponedError if the limits don't allow them.
function countSyncCalls(count) {
    const minute = Math.floor(Date.now() / MINUTE);
    const calls = {};
    let lastHour = count;
    for (const key of Object.keys(writerState.calls)) {
        // any 60 minutes lie within 61 of the counters, any 60 seconds within two
        if (Number(key) >= minute - 60 && Number(key) <= minute) {
            calls[key] = writerState.calls[key];
            lastHour += calls[key];
        }
    }
    if ((calls[minute] || 0) + (calls[minute - 1] || 0) + count > SYNC_CALLS_PER_MINUTE) {
        throw new PostponedError((minute + 1) * MINUTE);
    }
    if (lastHour > SYNC_CALLS_PER_HOUR) {
        throw new PostponedError((Math.min(...Object.keys(calls).map(Number)) + 61) * MINUTE);
    }
    calls[minute] = (calls[minute] || 0) + count;
    return calls;
}

// See publishHistory(). The other items can take 8 % of the quota more on one device than on another.
const NEARLY_FULL_SHARE = 0.9;
let lastSyncWriteAt = 0;
// What this script last wrote to each history key of storage.sync, as JSON (undefined: removed), to
// tell its own changes from other devices'. That only saves passes that would find nothing to do.
let ownSyncWrite = {};

// At most one set and one remove. They are counted, in storage.local, before they are made: they count
// also when they fail or the background is stopped. Resolves to false, with nothing written, if another
// device has changed storage.sync since generation.
async function changeSync(items, removedKeys, generation = syncGeneration) {
    const isSet = Object.keys(items).length > 0;
    const isRemove = removedKeys.length > 0;
    if (!isSet && !isRemove) {
        return true;
    }
    if (syncGeneration === generation) {
        await saveWriterState({ calls: countSyncCalls(Number(isSet) + Number(isRemove)) });
    }
    if (syncGeneration !== generation) {
        return false;
    }
    lastSyncWriteAt = Date.now();
    // before the calls: browsers may fire storage.onChanged before their callbacks
    ownSyncWrite = {};
    Object.keys(items).forEach(key => { ownSyncWrite[key] = [JSON.stringify(items[key])]; });
    removedKeys.forEach(key => { ownSyncWrite[key] = [...(ownSyncWrite[key] || []), undefined]; });
    try {
        if (isSet) {
            await callStorage("sync", "set", items);
        }
        if (isRemove) {
            if (syncGeneration !== generation) {
                return false;
            }
            await callStorage("sync", "remove", removedKeys);
        }
    } catch (error) {
        // a change that matches a failed write is somebody else's
        ownSyncWrite = {};
        throw error;
    }
    return true;
}

// The history keys another device changed
function foreignSyncKeys(changes) {
    return syncHistoryKeys(changes).filter(key => !(ownSyncWrite[key] || []).includes(JSON.stringify(changes[key].newValue)));
}

// Goes up with every such change: what was read before it is out of date
let syncGeneration = 0;
// What such changes brought, until a pass has stored it: storage.sync may hold something else again by
// the time the pass reads it (a write under way here, a third device)
let receivedEntries = [];
// The newest clear such changes brought
let receivedClearAt = 0;
// Another device took history out of storage.sync: until this time no pass runs. If the user cleared it
// there, the rest goes too, maybe in later events, and it stays empty (isSyncLeftCleared); if something
// is left by then, it wasn't that, and what is missing is put back.
let removalSettledAt = 0;
const REMOVAL_SETTLE_TIME = 10 * 1000;

function receiveSyncChange(changes, keys) {
    syncGeneration++;
    ownSyncWrite = {};
    const items = {};
    keys.filter(key => changes[key].newValue !== undefined).forEach(key => { items[key] = changes[key].newValue; });
    let received = { clearedAt: 0, entries: [] };
    try {
        received = readSyncHistory(items);
    } catch (error) {
        logWriterProblem(error); // a newer version's: the pass reports it
    }
    receivedEntries.push(...received.entries.filter(entry => entry.timestamp !== null));
    if (received.clearedAt > receivedClearAt) {
        receivedClearAt = received.clearedAt;
        queueTask(() => rememberClear(received.clearedAt)).catch(logWriterProblem);
    }

    if (received.entries.length > 0) {
        // no longer cleared, if it was here
        queueTask(async () => {
            await loadWriterState();
            await saveWriterState({ paused: false });
        }).catch(logWriterProblem);
    } else if (keys.some(key => !(key in items) && (key === SYNC_META_KEY || (Array.isArray(changes[key].oldValue) && changes[key].oldValue.length > 0)))) {
        // (a history that shrinks empties a batch before it removes it)
        removalSettledAt = Date.now() + REMOVAL_SETTLE_TIME;
    }
}

// The time of a clear is kept from the moment it was seen: another device may put an older state back
// before the next pass
async function rememberClear(clearedAt) {
    const items = await callStorage("local", "get", [CLEAR_SENTINEL_KEY]);
    if (clearedAt > newestClear(items[CLEAR_SENTINEL_KEY])) {
        await callStorage("local", "set", { [CLEAR_SENTINEL_KEY]: clearedAt });
    }
}

// Makes storage.sync (sync: its snapshot) hold the history, as much of it as fits. Resolves to what is
// in it then, {entries, droppedCount}, or to null if another device changed it meanwhile and the caller
// has to start over. Writes nothing if it is all there already.
// hasNews: this device has something to add since its last pass, or the user asked for one.
async function publishHistory(sync, history, clearedAt, generation, { isCommand, hasNews }) {
    // the keys in the order Chrome gives them back in
    const meta = clearedAt > 0 ? { clearedAt, version: SYNC_FORMAT_VERSION } : { version: SYNC_FORMAT_VERSION };
    const budget = getSyncHistoryBudget(sync, writerApi.storage.sync.QUOTA_BYTES);
    const { batches, droppedCount } = buildSyncBatches(sortNewestFirst(history), history, budget, meta);
    const published = { entries: syncEntriesOf(batches), droppedCount };
    if (isSyncUpToDate(sync, batches)) {
        return published;
    }
    const held = syncEntriesOf(sync).length;
    if (!hasNews && held < published.entries.length) {
        // Nearly full, and another device, whose other items take more room, keeps a little less of the
        // same history: left as it is, or the two would go on adding and removing the oldest ones
        const fewer = buildSyncBatches(sortNewestFirst(history).slice(0, held), history, budget, meta).batches;
        if (JSON.stringify(fewer).length > budget * NEARLY_FULL_SHARE) {
            if (isSyncUpToDate(sync, fewer)) {
                return { entries: syncEntriesOf(fewer), droppedCount: droppedCount + published.entries.length - held };
            }
        }
    }
    if (!isCommand && Date.now() < writerState.retryAt) {
        throw new PostponedError(writerState.retryAt, "the last write to sync storage failed");
    }

    const items = {};
    for (const key of Object.keys(batches)) {
        if (JSON.stringify(batches[key]) !== JSON.stringify(sync[key])) {
            items[key] = batches[key];
        }
    }
    // Old batches this write doesn't replace are emptied in it, so that they don't count against the
    // quota while it is checked, and removed after it
    const stale = syncHistoryKeys(sync).filter(key => !(key in batches));
    for (const key of stale) {
        if (!Array.isArray(sync[key]) || sync[key].length > 0) {
            items[key] = [];
        }
    }
    if (!await changeSync(items, stale, generation)) {
        return null;
    }

    return isSyncUpToDate(await callStorage("sync", "get", null), batches) ? published : null;
}

// --- A pass ---

async function readStores() {
    const sync = await callStorage("sync", "get", null);
    const local = await readLocal(null);
    return { sync, local, dirty: local[HISTORY_DIRTY_KEY] ?? null };
}

// now: the time for entries without one
function mergeStores({ sync, local }, now) {
    const synced = readSyncHistory(sync);
    const clearedAt = newestClear(local[CLEAR_SENTINEL_KEY], synced.clearedAt, receivedClearAt);
    synced.entries.push(...receivedEntries);
    return { clearedAt, history: mergeSyncEntries(readLocalHistory(local, clearedAt), synced, clearedAt, now) };
}

// Whether storage.sync stays as it is: it was cleared, here (paused) or on another device, and nothing
// was marked since
function isSyncLeftCleared({ sync, dirty }) {
    const isEmptied = writerState.published && syncHistoryKeys(sync).length === 0;
    return (writerState.paused || isEmptied) && dirty === writerState.synced;
}

function holdsBatches(sync) {
    return syncHistoryKeys(sync).some(key => key !== SYNC_META_KEY);
}

// Whether a YouTube page has loaded the history since the last pass
let isReconcileAsked = false;

// Resolves to what storage.sync holds then (see publishHistory), or to null if it was left cleared.
// remove(history): takes operations out of the merged history before it is stored.
async function runPass({ isCommand = false, remove = null } = {}) {
    const startedAt = Date.now();
    for (let attempt = 0; attempt < PASS_ATTEMPTS; attempt++) {
        if (!isCommand && Date.now() < removalSettledAt) {
            requestPass();
            return null;
        }
        const generation = syncGeneration;
        const stores = await readStores();
        const receivedCount = receivedEntries.length;
        if (writerState.localCleared && !isCommand && !isReconcileAsked && stores.dirty === writerState.synced) {
            await rememberClear(readSyncHistory(stores.sync).clearedAt);
            await saveWriterState({ error: null, failures: 0, retryAt: 0 });
            return null;
        }
        const { history, clearedAt } = mergeStores(stores, startedAt);
        if (remove) {
            remove(history);
        }
        await writeLocalHistory(stores.local, history, { clearedAt });
        receivedEntries.splice(0, receivedCount);

        // (what a command removes must not stay in what is left there)
        const isLeftCleared = isSyncLeftCleared(stores) && !(remove && holdsBatches(stores.sync));
        const published = isLeftCleared ? null : await publishHistory(stores.sync, history, clearedAt, generation,
            { isCommand, hasNews: stores.dirty !== writerState.synced });
        if ((!isLeftCleared && published === null) || (isCommand && syncGeneration !== generation)) {
            continue;
        }
        isReconcileAsked = false;
        const state = { synced: stores.dirty, localCleared: false, error: null, failures: 0, retryAt: 0 };
        if (published !== null) {
            state.paused = false;
            state.published = published.entries.length > 0 || syncHistoryKeys(stores.sync).length > 0;
        }
        // both stores are as they should be: if this fails, the next pass finds nothing to do
        await saveWriterState(state).catch(logWriterProblem);
        return published;
    }
    throw new Error("sync storage keeps changing while it is written, try again");
}

// A pass whose failure is remembered, shown by the settings page and the popup, and followed by others
// until one succeeds
async function runRetriedPass(options) {
    try {
        await loadWriterState();
        if (writerState.retryAt > Date.now() + 2 * 60 * MINUTE) {
            // no wait is that long: the computer's clock was set back
            writerState.retryAt = 0;
        }
        return await runPass(options);
    } catch (error) {
        logWriterProblem(error);
        await rememberFailure(error).catch(logWriterProblem);
        throw error;
    }
}

async function rememberFailure(error) {
    if (writerState === null) {
        // storage.local can't be read: there is no state to add to
        return;
    }
    const isPostponed = error instanceof PostponedError;
    if (isPostponed && writerState.retryAt >= error.retryAt) {
        return; // it still waits after the failure before
    }
    const delay = RETRY_DELAYS[Math.min(writerState.failures, RETRY_DELAYS.length - 1)];
    await saveWriterState({
        error: { message: error.message, at: Date.now(), postponed: isPostponed },
        failures: writerState.failures + (isPostponed ? 0 : 1),
        retryAt: isPostponed ? error.retryAt : Date.now() + Math.round(delay * (1 + 0.2 * Math.random())),
    });
}

// --- When passes and commands run ---

// One at a time, in the order they came
let writerQueue = Promise.resolve();
let unfinishedTasks = 0;
let passTimer = null;
let passRequestedAt = 0;
let isPassQueued = false;
let retryTimer = null;
// null: not known, the background was just started
let isAlarmSet = null;

function queueTask(task) {
    unfinishedTasks++;
    const result = writerQueue.then(task).finally(() => {
        unfinishedTasks--;
        watchRemainingWork();
    });
    writerQueue = result.catch(() => {});
    return result;
}

function requestPass() {
    const now = Date.now();
    if (passTimer === null) {
        passRequestedAt = now;
    }
    // (a time ahead: the computer's clock was set back)
    lastSyncWriteAt = Math.min(lastSyncWriteAt, now);
    removalSettledAt = Math.min(removalSettledAt, now + REMOVAL_SETTLE_TIME);
    clearTimeout(passTimer);
    const settledAt = Math.min(now + PASS_DELAY, passRequestedAt + PASS_MAX_WAIT);
    passTimer = setTimeout(startPass, Math.max(settledAt, lastSyncWriteAt + PASS_WRITE_INTERVAL, removalSettledAt) - now);
    setHistoryAlarm(true);
}

function startPass() {
    passTimer = null;
    if (isPassQueued) {
        return;
    }
    isPassQueued = true;
    queueTask(async () => {
        isPassQueued = false;
        if (Date.now() < lastSyncWriteAt + PASS_WRITE_INTERVAL) {
            // the one before wrote after this one was scheduled
            requestPass();
            return;
        }
        await runRetriedPass();
    }).catch(() => {});
}

function setHistoryAlarm(isWanted) {
    if (isAlarmSet === isWanted) {
        return;
    }
    isAlarmSet = isWanted;
    if (isWanted) {
        writerApi.alarms.create(HISTORY_ALARM, { periodInMinutes: 1 });
    } else {
        writerApi.alarms.clear(HISTORY_ALARM);
    }
}

function watchRemainingWork() {
    clearTimeout(retryTimer);
    // the last pass went well, except that this couldn't be stored
    const isUnsaved = writerState !== null && JSON.stringify(writerState) !== storedWriterState;
    if (writerState === null || (isUnsaved && writerState.retryAt === 0)) {
        retryTimer = setTimeout(requestPass, RETRY_DELAYS[0]);
    } else if (writerState.retryAt > 0) {
        retryTimer = setTimeout(requestPass, Math.max(0, writerState.retryAt - Date.now()));
    }
    setHistoryAlarm(passTimer !== null || unfinishedTasks > 0 || writerState === null || isUnsaved || writerState.retryAt > 0
        || writerState.synced !== dirtyMark);
}

// --- Commands of the settings page ---
// Each reads everything it needs before it changes anything, and stops at the first step that fails.
// Marks recorded while it runs stay, and the next pass takes them in.

async function forceSync() {
    // as if something had been marked: also for the next tries, if this one fails
    await callStorage("local", "set", { [HISTORY_DIRTY_KEY]: newDirtyMark() });
    const { entries, droppedCount } = await runRetriedPass({ isCommand: true });
    return { syncedCount: entries.length, droppedCount };
}

// operations: {operation: time}, one per video. Once they are stored on this device a failure is only
// one to publish them, which is tried again: the error has stored: true.
async function importHistory({ operations }) {
    const imported = operations && typeof operations === "object" ? Object.keys(operations) : [];
    if (imported.length === 0 || !imported.every(key => isHistoryOperation(key) && isHistoryTimestamp(operations[key]))) {
        throw new Error("not a watch history");
    }
    const stores = await readStores();
    // what other devices marked counts too, and a clear that hasn't been applied here yet
    const { history, clearedAt } = mergeStores(stores, Date.now());
    const accepted = {};
    const fromBeforeClear = [];
    for (const operation of imported) {
        if (isCovered(operations[operation], clearedAt)) {
            fromBeforeClear.push(operation);
        } else if (mergeOperation(history, operation, operations[operation])) {
            accepted[operation] = operations[operation];
        }
    }
    // A backup from before a propagated clear, brought back by the user after it: its operations would
    // all fall to the clear again. They get times since the clear, in their order, except for a video
    // that has a state since.
    const restored = fromBeforeClear.filter(operation => knownOperation(history, operation) === null)
        .sort((a, b) => operations[a] - operations[b]);
    const earliest = nextSecond(clearedAt);
    const span = Math.max(0, Date.now() - earliest);
    restored.forEach((operation, index) => {
        accepted[operation] = earliest + Math.floor(span * (index + 1) / restored.length);
    });
    // the mark also when all of them are known: storage.sync may have been left cleared
    await setLocalHistory(stores.local, accepted, { [HISTORY_DIRTY_KEY]: newDirtyMark() });

    try {
        const { entries } = await runRetriedPass({ isCommand: true });
        const synced = new Set(entries.map(entry => unpackSyncEntry(entry).operation));
        return { total: imported.length, synced: imported.filter(operation => synced.has(operation)).length };
    } catch (error) {
        error.stored = true;
        throw error;
    }
}

// scope: "both", "propagate" (both, and every synced device), "local" or "sync". Sync goes first, then
// local, then the tabs are told.
async function clearHistory({ scope }) {
    if (!["both", "propagate", "local", "sync"].includes(scope)) {
        throw new Error("unknown scope");
    }
    const generation = syncGeneration;
    const local = await callStorage("local", "get", null);
    const sync = scope === "local" ? {} : await callStorage("sync", "get", null);
    const synced = readSyncHistory(sync);
    if (scope !== "propagate" && synced.clearedAt > 0) {
        // the time of an earlier clear goes from storage.sync: this device may not have kept it yet
        await rememberClear(synced.clearedAt);
    }
    // Later than any clear this device has seen. The end of the second before: a mark made from now on
    // stays, also one of a page that hasn't heard of the clear.
    const clearedAt = scope !== "propagate" ? 0
        : Math.max(toSeconds(Date.now()) * 1000 - 1, newestClear(local[CLEAR_SENTINEL_KEY], synced.clearedAt) + 1);

    let isWritten;
    if (scope === "propagate") {
        // one write empties every batch and sets the time of the clear, which the other devices apply
        const batchKeys = Object.keys(synced.batches);
        isWritten = await changeSync({
            [SYNC_META_KEY]: { clearedAt, version: SYNC_FORMAT_VERSION },
            ...Object.fromEntries(batchKeys.map(key => [key, []])),
        }, batchKeys, generation);
    } else {
        isWritten = await changeSync({}, syncHistoryKeys(sync), generation);
    }
    if (scope !== "local") {
        const left = await callStorage("sync", "get", null);
        if (!isWritten || holdsBatches(left) || (scope === "propagate" ? (left[SYNC_META_KEY] || {}).clearedAt !== clearedAt : SYNC_META_KEY in left)) {
            throw new Error("another device wrote to sync storage while it was cleared, try again");
        }
    }
    receivedEntries = [];

    const state = { synced: local[HISTORY_DIRTY_KEY] ?? null, localCleared: scope === "local" };
    if (scope !== "local") {
        state.paused = scope !== "propagate";
        state.published = scope === "propagate";
    }
    if (scope === "sync") {
        await saveWriterState(state);
        return {};
    }
    await writeLocalHistory(local, {}, { removeAll: true });
    const items = { [LOCAL_RESET_KEY]: Math.max(Date.now(), (Number(local[LOCAL_RESET_KEY]) || 0) + 1) };
    if (scope === "propagate") {
        items[CLEAR_SENTINEL_KEY] = clearedAt;
    }
    await saveWriterState(state, items);
    return {};
}

// Replaces this device's history with what storage.sync holds, checked strictly (parseSyncHistory). The
// new history is written before the old is removed, so a failure leaves at least one of them whole.
async function forcePull() {
    const parsed = parseSyncHistory(await callStorage("sync", "get", null));
    const local = await callStorage("local", "get", null);
    const clearedAt = newestClear(local[CLEAR_SENTINEL_KEY], parsed.clearedAt, receivedClearAt);
    const pulled = mergeSyncEntries({}, parsed, clearedAt, Date.now());
    const count = Object.keys(pulled).length;
    if (count === 0) {
        return { count, empty: true };
    }
    await writeLocalHistory(local, pulled, { clearedAt, removeAll: true });
    await saveWriterState({ synced: local[HISTORY_DIRTY_KEY] ?? null, paused: false, localCleared: false, published: true }, {
        [LOCAL_RESET_KEY]: Math.max(Date.now(), (Number(local[LOCAL_RESET_KEY]) || 0) + 1),
    });
    const after = parseSyncHistory(await callStorage("sync", "get", null));
    if (JSON.stringify(after) !== JSON.stringify(parsed)) {
        throw new Error("sync storage changed during the pull, try again");
    }
    receivedEntries = [];
    return { count };
}

// Removes the count oldest operations of both stores together
async function clearOldest({ count }) {
    if (!Number.isInteger(count) || count < 1 || count > CLEAR_OLDEST_MAX) {
        throw new Error("The number of videos to clear must be a whole number from 1 to " + CLEAR_OLDEST_MAX);
    }
    // not after local was changed
    countSyncCalls(2);
    let removed = null;
    await runPass({
        isCommand: true,
        remove(history) {
            if (removed === null) {
                removed = Object.fromEntries(sortNewestFirst(history).slice(-count).map(operation => [operation, history[operation]]));
            }
            for (const operation of Object.keys(removed)) {
                // If the pass had to start over: also the opposite one that had lost to it, but not one
                // marked since
                const known = knownOperation(history, operation);
                if (known !== null && history[known] <= removed[operation]) {
                    delete history[known];
                }
            }
        },
    });
    return { removed: Object.keys(removed).length };
}

const HISTORY_COMMANDS = new Map([
    ["sync", forceSync],
    ["import", importHistory],
    ["clear", clearHistory],
    ["forcePull", forcePull],
    ["clearOldest", clearOldest],
]);

async function runCommand(command, message) {
    let changesBefore = 0;
    try {
        return { ok: true, ...await queueTask(async () => {
            await loadWriterState();
            changesBefore = storageChanges;
            return command(message);
        }) };
    } catch (error) {
        logWriterProblem(error);
        if (storageChanges > changesBefore) {
            // merges again whatever it left half done
            requestPass();
        }
        const { retryAt, stored } = error;
        return { ok: false, error: error.message, postponed: error instanceof PostponedError, retryAt, stored };
    }
}

// --- Events. All registered while the script loads, or the browser doesn't start the background for them. ---

writerApi.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "sync") {
        const foreignKeys = foreignSyncKeys(changes);
        if (foreignKeys.length > 0) {
            receiveSyncChange(changes, foreignKeys);
            requestPass();
        }
        return;
    }
    if (areaName !== "local") {
        return;
    }
    restoreOverwritten(changes);
    const dirty = changes[HISTORY_DIRTY_KEY];
    if (dirty && dirty.newValue !== undefined) {
        dirtyMark = dirty.newValue;
        dirtyChanges++;
        if (writerState === null || writerState.synced !== dirtyMark) {
            requestPass();
        }
    }
});

writerApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.action !== HISTORY_ACTION || sender.id !== writerApi.runtime.id) {
        return;
    }
    if (message.command === "wake" || message.command === "reconcile") {
        isReconcileAsked = isReconcileAsked || message.command === "reconcile";
        requestPass();
        sendResponse({ ok: true });
        return;
    }
    // the others only from the extension's own pages, not from a YouTube tab
    const command = HISTORY_COMMANDS.get(message.command);
    if (!command || !String(sender.url).startsWith(writerApi.runtime.getURL(""))) {
        sendResponse({ ok: false, error: "unknown command" });
        return;
    }
    runCommand(command, message).then(sendResponse);
    return true; // answers asynchronously
});

writerApi.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === HISTORY_ALARM && (writerState === null || Date.now() >= writerState.retryAt)) {
        requestPass();
    }
});

// the browser started, or the extension was installed or updated: starts the background, that is all
// it takes
writerApi.runtime.onStartup.addListener(requestPass);
writerApi.runtime.onInstalled.addListener(requestPass);

requestPass();
