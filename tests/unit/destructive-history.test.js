/**
 * The settings page's destructive watch-history actions (Clear Oldest, Clear all in its four scopes,
 * Force Pull, export and import) must never lose or resurrect history by accident.
 *
 * Runs the settings page (util.js + common.js + settings.js in one context) and a YouTube tab
 * (util.js + common.js) on storage that answers asynchronously, fires storage.onChanged for set and
 * remove and is shared by both (tests/helpers/shared-storage.js). Test names start with the number
 * of the acceptance criterion they check.
 */

const fs = require('fs');
const path = require('path');
const sharedStorage = require('../helpers/shared-storage');
const { loadSharedContext, settle, clone } = sharedStorage;

// every hook and fault a test sets up must have been used: one that never fires proves nothing
const storages = [];
function createSharedStorage(options) {
    const shared = sharedStorage.createSharedStorage(options);
    storages.push(shared);
    return shared;
}

const SETTINGS_FILES = ['util.js', 'common.js', 'pages/settings/settings.js'];
const TAB_FILES = ['util.js', 'common.js'];
const SETTINGS_HTML = fs.readFileSync(path.join(__dirname, '../../pages/settings/settings.html'), 'utf8');

const HOUR = 3600 * 1000;
const T0 = Date.UTC(2026, 10, 1); // whole seconds
const HISTORY_KEY = /^[wn][A-Za-z0-9_-]{11}$/;

// 11-character video ids: v0000000000, v0000000001, ...
const vid = i => 'v' + String(i).padStart(10, '0');
// an id from "another device": only in sync
const remoteVid = i => 'r' + String(i).padStart(10, '0');

function localHistory(n, { start = 0, ts = T0 } = {}) {
    const out = {};
    for (let i = start; i < start + n; i++) {
        out['w' + vid(i)] = ts - i * HOUR;
    }
    return out;
}

const packed = (op, ms) => op + ':' + Math.floor(ms / 1000).toString(36);

// sync storage in v2 format, vw_meta first, `perBatch` entries per batch
function syncOf(history, { perBatch = 10, meta = { version: 2 } } = {}) {
    const ops = Object.keys(history).sort((a, b) => history[b] - history[a]);
    const sync = meta ? { vw_meta: meta } : {};
    for (let i = 0; i * perBatch < ops.length; i++) {
        sync['vw_' + i] = ops.slice(i * perBatch, (i + 1) * perBatch).map(op => packed(op, history[op]));
    }
    return sync;
}

const historyKeys = store => Object.keys(store).filter(key => HISTORY_KEY.test(key)).sort();
const historyOf = store => Object.fromEntries(historyKeys(store).map(key => [key, store[key]]));
// keys that look like history but aren't: packed entries stored as keys, bare ids, etc.
const junkKeys = store => Object.keys(store).filter(key =>
    !HISTORY_KEY.test(key) && /^[wn]?[A-Za-z0-9_-]{11}(:.*)?$/.test(key));
const syncEntries = sync => Object.keys(sync)
    .filter(key => /^vw_\d+$/.test(key) && Array.isArray(sync[key]))
    .reduce((acc, key) => acc.concat(sync[key]), []);

function memoryHistory(ctx) {
    return historyOf(ctx.get('watchedVideos'));
}

function loadSettingsPage(shared) {
    document.documentElement.innerHTML = SETTINGS_HTML.replace(/^<!DOCTYPE html>/i, '');
    const page = loadSharedContext(shared, 'settings', SETTINGS_FILES, { settings: { ...DEFAULT_SETTINGS } });
    page.run('lastSyncUpdate = 0');
    return page;
}

async function loadTab(shared, name = 'tab') {
    const tab = loadSharedContext(shared, name, TAB_FILES, { settings: { ...DEFAULT_SETTINGS } });
    await tab.context.loadWatchedVideos();
    await settle();
    tab.run('lastSyncUpdate = 0');
    return tab;
}

const result = () => document.getElementById('sync-result');
function lastToast() {
    const toasts = document.querySelectorAll('#toast-container .toast');
    const toast = toasts[toasts.length - 1];
    return toast ? { text: toast.textContent, error: toast.classList.contains('toast--error') } : null;
}

async function clearAll(page, scope) {
    document.querySelector(`input[name="clear-scope"][value="${scope}"]`).checked = true;
    await page.context.performClearVideos();
    await settle();
}

const syncWrites = (shared, context) => shared.calls.filter(call =>
    call.context === context && call.area === 'sync' && (call.method === 'set' || call.method === 'remove'));

// The tab syncs now, not after the throttle, and the write really happens
async function tabSyncs(shared, tab) {
    tab.run('lastSyncUpdate = 0');
    const before = syncWrites(shared, tab.name).length;
    await tab.context.syncWatchedVideos();
    await settle();
    return syncWrites(shared, tab.name).length - before;
}

afterEach(() => {
    jest.useRealTimers();
    for (const shared of storages.splice(0)) {
        expect(shared.hooks).toHaveLength(0);
        expect(shared.faults).toHaveLength(0);
    }
});

describe('A. Clear Oldest', () => {
    test.each(['-1', '0', '', '1.5', '1e3', '5001', '12abc', '  '])(
        '#1 Clear Oldest with "%s" deletes nothing and says the number must be 1 to 5000', async (value) => {
            const local = localHistory(5);
            const shared = createSharedStorage({ local, sync: syncOf(local) });
            const page = loadSettingsPage(shared);
            const input = document.getElementById('clear-oldest-count');
            input.value = value;

            await page.context.clearOldestVideosHandler();
            await settle();

            expect(historyOf(shared.local)).toEqual(local);
            expect(shared.sync).toEqual(syncOf(local));
            expect(result().textContent).toMatch(/1/);
            expect(result().textContent).toMatch(/5,?000/);
            expect(result().textContent).not.toMatch(/Cleared/);
            expect(result().className).toContain('sync-result--error');
            expect(input.getAttribute('aria-invalid')).toBe('true');
        });

    test('#2 a valid count removes exactly the oldest videos and the message stays after the counts refresh', async () => {
        const local = localHistory(5);
        const shared = createSharedStorage({ local, sync: syncOf(local) });
        const page = loadSettingsPage(shared);
        document.getElementById('clear-oldest-count').value = '2';

        await page.context.clearOldestVideosHandler();
        await settle();

        expect(historyKeys(shared.local)).toEqual(['w' + vid(0), 'w' + vid(1), 'w' + vid(2)]);
        expect(syncEntries(shared.sync)).toHaveLength(3);
        expect(result().textContent).toBe('Cleared 2 oldest videos. Quota freed up.');
        expect(result().className).toContain('sync-result--success');
        expect(document.getElementById('local-video-count').textContent).toBe('3');
        expect(document.getElementById('sync-video-count').textContent).toBe('3');
        expect(document.getElementById('clear-oldest-count').hasAttribute('aria-invalid')).toBe(false);
    });

    test.each([
        ['negative', -1], ['zero', 0], ['NaN', NaN], ['decimal', 1.5], ['string', '2'], ['above 5000', 5001],
        ['undefined', undefined], ['Infinity', Infinity],
    ])('#3 clearOldestVideos rejects a %s count and changes nothing', async (label, count) => {
        const local = localHistory(5);
        const shared = createSharedStorage({ local, sync: syncOf(local) });
        const tab = await loadTab(shared);
        const syncBefore = clone(shared.sync);
        const writesBefore = syncWrites(shared, 'tab').length;

        await expect(tab.context.clearOldestVideos(count)).rejects.toThrow();
        await settle();

        expect(memoryHistory(tab)).toEqual(local);
        expect(historyOf(shared.local)).toEqual(local);
        expect(shared.sync).toEqual(syncBefore);
        expect(syncWrites(shared, 'tab').length).toBe(writesBefore);
    });

    test('#3 clearOldestVideos accepts 1 and 5000', async () => {
        const local = localHistory(5);
        const shared = createSharedStorage({ local, sync: syncOf(local) });
        const tab = await loadTab(shared);
        await expect(tab.context.clearOldestVideos(1)).resolves.toBe(1);
        tab.run('lastSyncUpdate = 0');
        await expect(tab.context.clearOldestVideos(5000)).resolves.toBe(4);
        await settle();
        expect(historyKeys(shared.local)).toEqual([]);
    });

    test('#4 when removing from storage.local fails, nothing is cleared or synced and the page says so', async () => {
        const local = localHistory(5);
        const shared = createSharedStorage({ local, sync: syncOf(local) });
        const page = loadSettingsPage(shared);
        document.getElementById('clear-oldest-count').value = '2';
        shared.faults.push({
            match: call => call.context === 'settings' && call.area === 'local' && call.method === 'remove',
            message: 'disk full',
        });

        await page.context.clearOldestVideosHandler();
        await settle();
        jest.useFakeTimers();
        jest.advanceTimersByTime(5000); // a throttled sync would run now
        jest.useRealTimers();
        await settle();

        expect(memoryHistory(page)).toEqual(local);
        expect(historyOf(shared.local)).toEqual(local);
        expect(syncWrites(shared, 'settings')).toEqual([]);
        expect(result().textContent).toBe('Failed to clear videos: disk full');
        expect(result().className).toContain('sync-result--error');
    });
});

describe('B. Clear all watched videos', () => {
    // 30 videos here, in 3 sync batches, plus 5 from another device only in sync
    function seed(options = {}) {
        const local = localHistory(30);
        const remote = {};
        for (let i = 0; i < 5; i++) remote['w' + remoteVid(i)] = T0 + (i + 1) * HOUR;
        const sync = options.emptySync ? {} : syncOf({ ...local, ...remote });
        return createSharedStorage({ local: { ...local, settings_cache: { a: 1 } }, sync, order: options.order });
    }

    test('#5 Both: Videos in sync and in local read 0, also after the page is reloaded', async () => {
        const shared = seed();
        const page = loadSettingsPage(shared);
        await clearAll(page, 'both');

        expect(document.getElementById('sync-video-count').textContent).toBe('0');
        expect(document.getElementById('local-video-count').textContent).toBe('0');
        expect(lastToast()).toEqual({ text: 'Cleared local and sync watched video data', error: false });

        const reloaded = loadSettingsPage(shared);
        await reloaded.context.runSyncDiagnostics();
        expect(document.getElementById('sync-video-count').textContent).toBe('0');
        expect(document.getElementById('local-video-count').textContent).toBe('0');
        expect(shared.local.settings_cache).toEqual({ a: 1 });
    });

    async function expectClearedEverywhere(shared, tab) {
        expect(memoryHistory(tab)).toEqual({});
        expect(historyKeys(shared.local)).toEqual([]);
        expect(junkKeys(shared.local)).toEqual([]);
        expect(syncEntries(shared.sync)).toEqual([]);
        // and the tab doesn't put it back
        expect(await tabSyncs(shared, tab)).toBeGreaterThan(0);
        expect(syncEntries(shared.sync)).toEqual([]);
        expect(historyKeys(shared.local)).toEqual([]);
        expect(memoryHistory(tab)).toEqual({});
    }

    test('#6 Both: a second context that loaded the history drops it and does not sync it back', async () => {
        const shared = seed();
        const tab = await loadTab(shared);
        expect(Object.keys(memoryHistory(tab))).toHaveLength(35);
        const page = loadSettingsPage(shared);

        await clearAll(page, 'both');

        await expectClearedEverywhere(shared, tab);
        expect(lastToast().error).toBe(false);
    });

    test('#6a Both with sync already empty: the second context still drops the history', async () => {
        const shared = seed({ emptySync: true });
        const tab = await loadTab(shared);
        expect(Object.keys(memoryHistory(tab))).toHaveLength(30);
        const page = loadSettingsPage(shared);

        await clearAll(page, 'both');

        await expectClearedEverywhere(shared, tab);
    });

    // 1200 videos: local is removed in 3 chunks; the tab loads before each storage call of the clear
    test.each(Array.from({ length: 12 }, (_, k) => k + 1))(
        '#6b Both: the second context loads completely before the clear\'s storage call %i', async (k) => {
            const local = localHistory(1200);
            const shared = createSharedStorage({ local, sync: syncOf(localHistory(40), { perBatch: 20 }) });
            const tab = await loadTab(shared);
            const page = loadSettingsPage(shared);
            const start = shared.seq.settings || 0;
            shared.hooks.push({
                match: call => call.context === 'settings' && call.seq === start + k,
                fn: () => tab.context.loadWatchedVideos(),
            });

            await clearAll(page, 'both');

            await expectClearedEverywhere(shared, tab);
            expect(lastToast().error).toBe(false);
        });

    test('#6b Both: the second context\'s pending sync fires in the middle of the clear', async () => {
        const local = localHistory(1200);
        const shared = createSharedStorage({ local, sync: syncOf(localHistory(40), { perBatch: 20 }) });
        const tab = await loadTab(shared);
        const page = loadSettingsPage(shared);
        // after the sync removal, before the local removals
        shared.hooks.push({
            match: call => call.context === 'settings' && call.area === 'local' && call.method === 'remove',
            fn: async () => {
                tab.run('lastSyncUpdate = 0');
                await tab.context.syncWatchedVideos();
            },
        });

        await clearAll(page, 'both');

        await expectClearedEverywhere(shared, tab);
        expect(lastToast().error).toBe(false);
    });

    test('#6a Both: a context that never loaded the history does not keep the videos it marked', async () => {
        const shared = seed({ emptySync: true });
        // a watch page: marks a video, never loads the history
        const tab = loadSharedContext(shared, 'tab', TAB_FILES, { settings: { ...DEFAULT_SETTINGS } });
        tab.context.watchVideo('m0000000001');
        await settle();
        expect(shared.local).toHaveProperty('wm0000000001');
        const page = loadSettingsPage(shared);

        await clearAll(page, 'both');

        expect(tab.get('watchedVideos')).not.toHaveProperty('wm0000000001');
        expect(await tabSyncs(shared, tab)).toBeGreaterThan(0);
        expect(syncEntries(shared.sync)).toEqual([]);
        expect(historyKeys(shared.local)).toEqual([]);
    });

    test('#8 Propagate: a second context with old-format ids in local does not deadlock applying the clear', async () => {
        const shared = seed();
        const tab = await loadTab(shared);
        const clearedAt = T0 + 100 * HOUR;
        // old-format id written after the load; the clear came from another device without an event
        shared.local[vid(500)] = T0;
        shared.sync = { vw_meta: { version: 2, clearedAt } };

        const synced = await Promise.race([
            tab.context.syncWatchedVideos().then(() => 'done'),
            new Promise(resolve => setTimeout(() => resolve('hung'), 2000)),
        ]);
        await settle();

        // loading to apply the clear converts the old-format id: that must not wait for this sync
        expect(synced).toBe('done');
        expect(shared.sync.vw_meta.clearedAt).toBe(clearedAt);
        // the old-format id predates the clear: it goes with the rest, not back in as new history
        expect(memoryHistory(tab)).toEqual({});
        expect(historyKeys(shared.local)).toEqual([]);
        expect(junkKeys(shared.local)).toEqual([]);
        expect(syncEntries(shared.sync)).toEqual([]);
    });

    test('#8 Propagate: a sync that waits for a load does not wait for itself when another load converts old-format ids', async () => {
        const shared = seed();
        const tab = await loadTab(shared);
        shared.local[vid(500)] = T0 + 200 * HOUR;
        // the tab's write finds a clear it has not applied and loads; meanwhile a sync change starts
        // a second load, which converts the old-format id and syncs
        shared.sync = { vw_meta: { version: 2, clearedAt: T0 + 100 * HOUR } };
        shared.hooks.push({
            match: call => call.context === 'tab' && call.area === 'local' && call.method === 'get' && call.arg === null,
            fn: () => { tab.run('historyGeneration++'); tab.context.loadWatchedVideos(); },
        });

        const synced = await Promise.race([
            tab.context.syncWatchedVideos().then(() => 'done', () => 'failed'),
            new Promise(resolve => setTimeout(() => resolve('hung'), 2000)),
        ]);
        await settle();

        expect(synced).not.toBe('hung');
        expect(tab.get('syncInProgress')).toBe(null);
    });

    test('#8 Propagate: a context that loads and syncs in the middle of the clear does not publish the old history', async () => {
        const local = localHistory(30);
        const shared = createSharedStorage({ local, sync: syncOf(local) });
        const tab = await loadTab(shared);
        const page = loadSettingsPage(shared);
        const start = shared.seq.settings || 0;
        // before each of the clear's storage calls: a complete load, then a sync
        for (let k = 1; k <= 8; k++) {
            shared.hooks.push({
                match: call => call.context === 'settings' && call.seq === start + k,
                fn: async () => {
                    await tab.context.loadWatchedVideos();
                    tab.run('lastSyncUpdate = 0');
                    await tab.context.syncWatchedVideos().catch(() => {});
                },
            });
        }
        const logStart = shared.log.length;

        await clearAll(page, 'propagate');
        await tabSyncs(shared, tab);

        expect(lastToast().error).toBe(false);
        expect(syncEntries(shared.sync)).toEqual([]);
        expect(historyKeys(shared.local)).toEqual([]);
        expect(memoryHistory(tab)).toEqual({});
        // the new sentinel was never in sync next to history
        const clearedAt = shared.sync.vw_meta.clearedAt;
        for (const snapshot of shared.log.slice(logStart)) {
            if (snapshot.sync.vw_meta && snapshot.sync.vw_meta.clearedAt === clearedAt) {
                expect(syncEntries(snapshot.sync)).toEqual([]);
            }
        }
    });

    test.each(['both', 'local'])('#6 %s: a watch page that marked a video before the clear and first loads after it does not bring the video back', async (scope) => {
        const shared = seed({ emptySync: true });
        const tab = loadSharedContext(shared, 'tab', TAB_FILES, { settings: { ...DEFAULT_SETTINGS } });
        tab.context.watchVideo('m0000000001');
        await settle();
        const page = loadSettingsPage(shared);
        // the watch page never hears of the reset: its listener is gone for this test
        shared.listeners = shared.listeners.filter(entry => entry.context !== 'tab');

        await clearAll(page, scope);
        await tabSyncs(shared, tab);

        expect(tab.get('watchedVideos')).not.toHaveProperty('wm0000000001');
        expect(historyKeys(shared.local)).toEqual([]);
        expect(syncEntries(shared.sync)).toEqual([]);
    });

    test('#6 a video marked on a watch page after the clear stays', async () => {
        const shared = seed({ emptySync: true });
        const page = loadSettingsPage(shared);
        await clearAll(page, 'both');
        await new Promise(resolve => setTimeout(resolve, 5));
        const tab = loadSharedContext(shared, 'tab', TAB_FILES, { settings: { ...DEFAULT_SETTINGS } });
        tab.context.watchVideo('m0000000002');

        await tabSyncs(shared, tab);

        expect(historyKeys(shared.local)).toEqual(['wm0000000002']);
        expect(syncEntries(shared.sync)).toHaveLength(1);
    });

    test.each(['events-first', 'callback-first'])(
        '#6c Both: a load in progress does not merge the sync snapshot it read before the clear (%s)', async (order) => {
            const shared = seed({ order });
            const tab = await loadTab(shared);
            const page = loadSettingsPage(shared);
            let loading;
            // the tab has read sync; the clear runs before its read of storage.local
            shared.hooks.push({
                match: call => call.context === 'tab' && call.area === 'local' && call.method === 'get' && call.arg === null,
                fn: () => clearAll(page, 'both'),
            });

            loading = tab.context.loadWatchedVideos();
            await loading;
            await settle();

            await expectClearedEverywhere(shared, tab);
        });

    test('#7 Sync only: local keeps every operation with its timestamp, and gets no junk keys', async () => {
        const local = localHistory(30);
        const shared = createSharedStorage({ local, sync: syncOf(local) });
        const tab = await loadTab(shared);
        const page = loadSettingsPage(shared);
        await page.context.loadWatchedVideos();
        await settle();

        await clearAll(page, 'sync');

        expect(historyOf(shared.local)).toEqual(local);
        expect(junkKeys(shared.local)).toEqual([]);
        expect(Object.keys(shared.sync).filter(key => key.startsWith('vw_'))).toEqual([]);
        expect(memoryHistory(tab)).toEqual(local);
        expect(memoryHistory(page)).toEqual(local);
        expect(Object.keys(tab.get('watchedVideos')).filter(key => key.includes(':'))).toEqual([]);
        expect(lastToast()).toEqual({ text: 'Cleared sync watched video data', error: false });
    });

    function expectNoClearedAtNextToHistory(shared, clearedAt) {
        for (const snapshot of shared.log) {
            const meta = snapshot.sync.vw_meta;
            if (meta && meta.clearedAt === clearedAt) {
                expect(syncEntries(snapshot.sync).filter(entry => !entry.startsWith('wnew'))).toEqual([]);
            }
        }
    }

    test('#8 Propagate: sync ends with no batches and the sentinel, and the second context empties', async () => {
        const shared = seed();
        const tab = await loadTab(shared);
        const page = loadSettingsPage(shared);

        await clearAll(page, 'propagate');

        const meta = shared.sync.vw_meta;
        expect(meta).toEqual({ version: 2, clearedAt: expect.any(Number) });
        expect(Object.keys(shared.sync).filter(key => /^vw_\d+$/.test(key))).toEqual([]);
        expect(shared.local.vw_last_cleared).toBe(meta.clearedAt);
        expectNoClearedAtNextToHistory(shared, meta.clearedAt);
        expect(memoryHistory(tab)).toEqual({});
        expect(tab.get('watchedVideos').vw_last_cleared).toBe(meta.clearedAt);
        expect(junkKeys(shared.local)).toEqual([]);
        expect(await tabSyncs(shared, tab)).toBeGreaterThan(0);
        expect(syncEntries(shared.sync)).toEqual([]);
        expect(shared.sync.vw_meta.clearedAt).toBe(meta.clearedAt);
        expect(lastToast()).toEqual({ text: 'Cleared all (propagated to synced devices) watched video data', error: false });
    });

    // A write the tab has already handed to the browser when the clear runs can't be stopped (the
    // known limit); this one has read sync before the clear and writes after it
    test('#8 Propagate: a second context whose sync write overlaps the clear does not publish old history next to the sentinel', async () => {
        const shared = seed();
        const tab = await loadTab(shared);
        const page = loadSettingsPage(shared);
        // the tab has read sync for its write; the clear runs before the tab hears back
        shared.hooks.push({
            after: true,
            match: call => call.context === 'tab' && call.area === 'sync' && call.method === 'get' && call.arg === null,
            fn: () => clearAll(page, 'propagate'),
        });

        tab.run('lastSyncUpdate = 0');
        await tab.context.syncWatchedVideos().catch(() => {});
        await settle();

        const meta = shared.sync.vw_meta;
        expect(meta.clearedAt).toEqual(expect.any(Number));
        expectNoClearedAtNextToHistory(shared, meta.clearedAt);
        expect(syncEntries(shared.sync)).toEqual([]);
        expect(memoryHistory(tab)).toEqual({});
        expect(historyKeys(shared.local)).toEqual([]);
        expect(await tabSyncs(shared, tab)).toBeGreaterThan(0);
        expect(syncEntries(shared.sync)).toEqual([]);
    });

    test('#8 Propagate: a second context that has not applied the clear does not write next to the sentinel', async () => {
        const shared = seed();
        const tab = await loadTab(shared);
        // the clear happened on another device: the tab hasn't heard of it (no event)
        const clearedAt = T0 + 100 * HOUR;
        shared.sync = { vw_meta: { version: 2, clearedAt } };

        expect(await tabSyncs(shared, tab)).toBeGreaterThan(0);

        expectNoClearedAtNextToHistory(shared, clearedAt);
        expect(syncEntries(shared.sync)).toEqual([]);
        expect(shared.sync.vw_meta.clearedAt).toBe(clearedAt);
        expect(memoryHistory(tab)).toEqual({});
        expect(historyKeys(shared.local)).toEqual([]);
        expect(shared.local.vw_last_cleared).toBe(clearedAt);
    });

    test.each(['both', 'sync', 'propagate'])('#9 %s changes all sync batches in one storage call', async (scope) => {
        const shared = seed();
        await loadTab(shared);
        const page = loadSettingsPage(shared);
        const logStart = shared.log.length;

        await clearAll(page, scope);

        const batchChanges = shared.log.slice(logStart).filter(entry =>
            entry.context === 'settings' && entry.area === 'sync' &&
            entry.changed.some(key => /^vw_\d+$/.test(key)));
        const first = batchChanges[0];
        // every batch there was (propagate also empties the keys a context might add meanwhile)
        expect(first.changed).toEqual(expect.arrayContaining(['vw_0', 'vw_1', 'vw_2', 'vw_3']));
        // propagate removes the batches it emptied afterwards: nothing left to see go
        for (const later of batchChanges.slice(1)) {
            const before = shared.log[shared.log.indexOf(later) - 1].sync;
            for (const key of later.changed.filter(k => /^vw_\d+$/.test(k))) {
                expect(before[key] === undefined || before[key].length === 0).toBe(true);
            }
        }
        for (const snapshot of shared.log) {
            if (syncEntries(snapshot.sync).some(entry => entry.includes(':'))) {
                expect(snapshot.sync.vw_meta && snapshot.sync.vw_meta.version).toBe(2);
            }
        }
    });

    test('#10 packed entries read while vw_meta is missing never become storage.local keys', async () => {
        const local = localHistory(3);
        const sync = syncOf(localHistory(6, { start: 10 }), { meta: null });
        const shared = createSharedStorage({ local, sync });
        const tab = await loadTab(shared);

        expect(junkKeys(shared.local)).toEqual([]);
        expect(Object.keys(tab.get('watchedVideos')).filter(key => key.includes(':'))).toEqual([]);
        // the operations themselves are imported
        expect(historyKeys(shared.local)).toEqual(expect.arrayContaining(['w' + vid(10), 'w' + vid(15)]));
        expect(historyKeys(shared.local)).toHaveLength(9);
    });

    test('#10 invalid operations from sync are never stored', async () => {
        const shared = createSharedStorage({
            local: {},
            sync: { vw_meta: { version: 2 }, vw_0: ['wshort:abc', 'x' + vid(1) + ':abc', 'w' + vid(2) + ':abc', 'w' + vid(3) + 'X'] },
        });
        await loadTab(shared);
        expect(Object.keys(shared.local)).toEqual(['w' + vid(2)]);
    });

    test.each([
        ['local read', call => call.area === 'local' && call.method === 'get'],
        ['sync read', call => call.area === 'sync' && call.method === 'get'],
    ])('#11 %s fails before the clear: nothing changes and an error toast says why', async (label, match) => {
        const shared = seed();
        const page = loadSettingsPage(shared);
        const before = clone({ sync: shared.sync, local: shared.local });
        shared.faults.push({ match: call => call.context === 'settings' && match(call), message: 'read failed' });

        await clearAll(page, 'both');

        expect({ sync: shared.sync, local: shared.local }).toEqual(before);
        expect(lastToast().error).toBe(true);
        expect(lastToast().text).toContain('read failed');
    });

    test.each([
        ['both', 'sync remove', call => call.area === 'sync' && call.method === 'remove'],
        ['both', 'local remove', call => call.area === 'local' && call.method === 'remove'],
        ['propagate', 'sentinel write', call => call.area === 'local' && call.method === 'set'],
        ['propagate', 'sync set', call => call.area === 'sync' && call.method === 'set'],
        ['propagate', 'local remove', call => call.area === 'local' && call.method === 'remove'],
    ])('#11 %s: a failing %s stops the clear with an error toast', async (scope, label, match) => {
        const shared = seed();
        const page = loadSettingsPage(shared);
        const logStart = shared.log.length;
        shared.faults.push({ match: call => call.context === 'settings' && match(call), message: 'write failed' });

        await clearAll(page, scope);

        expect(lastToast().error).toBe(true);
        expect(lastToast().text).toContain('write failed');
        for (const snapshot of shared.log.slice(logStart)) {
            const meta = snapshot.sync.vw_meta;
            if (meta && meta.clearedAt) {
                expect(syncEntries(snapshot.sync)).toEqual([]);
            }
        }
    });

    test('#12 Local only: the second context forgets history that only this device had', async () => {
        const local = localHistory(10);
        // sync holds the first 5 only
        const synced = localHistory(5);
        const shared = createSharedStorage({ local, sync: syncOf(synced) });
        const tab = await loadTab(shared);
        const page = loadSettingsPage(shared);

        await clearAll(page, 'local');

        expect(lastToast()).toEqual({ text: 'Cleared local watched video data', error: false });
        // the history in sync comes back on the next load, the rest is gone
        expect(memoryHistory(tab)).not.toHaveProperty('w' + vid(9));
        await tabSyncs(shared, tab);
        expect(syncEntries(shared.sync).some(entry => entry.startsWith('w' + vid(9)))).toBe(false);
        expect(historyKeys(shared.local)).not.toContain('w' + vid(9));
        expect(junkKeys(shared.local)).toEqual([]);
    });
});

describe('C. Force Pull', () => {
    function seed(sync, local = localHistory(4, { start: 100 })) {
        return createSharedStorage({ local: { ...local, settings_cache: { a: 1 }, vw_last_cleared: 5 }, sync });
    }

    test('#13 an unreadable sync storage changes nothing and the result says why', async () => {
        const remote = localHistory(6);
        const shared = seed(syncOf(remote));
        const page = loadSettingsPage(shared);
        await page.context.loadWatchedVideos();
        await settle();
        const localBefore = clone(shared.local);
        const memoryBefore = memoryHistory(page);
        shared.faults.push({
            match: call => call.context === 'settings' && call.area === 'sync' && call.method === 'get',
            message: 'sync unavailable',
        });

        await page.context.forcePullFromSync();
        await settle();

        expect(shared.local).toEqual(localBefore);
        expect(memoryHistory(page)).toEqual(memoryBefore);
        expect(result().textContent).toBe('Force pull failed: sync unavailable');
        expect(result().className).toContain('sync-result--error');
    });

    const id = vid(1);
    test.each([
        ['meta of version 3', { vw_meta: { version: 3 }, vw_0: ['w' + id + ':abc'] }],
        ['meta not an object', { vw_meta: 'x', vw_0: ['w' + id + ':abc'] }],
        ['a gap in the batches', { vw_meta: { version: 2 }, vw_0: ['w' + id + ':abc'], vw_2: ['w' + vid(2) + ':abc'] }],
        ['a batch that is not a list', { vw_meta: { version: 2 }, vw_0: 'w' + id }],
        ['an entry that is not a string', { vw_meta: { version: 2 }, vw_0: [42] }],
        ['an id of 10 characters', { vw_meta: { version: 2 }, vw_0: ['wabcdefghij:abc'] }],
        ['an operation other than w/n', { vw_meta: { version: 2 }, vw_0: ['x' + id + ':abc'] }],
        ['a timestamp that is not base 36', { vw_meta: { version: 2 }, vw_0: ['w' + id + ':ab-c'] }],
        ['a zero timestamp', { vw_meta: { version: 2 }, vw_0: ['w' + id + ':0'] }],
        ['an empty timestamp', { vw_meta: { version: 2 }, vw_0: ['w' + id + ':'] }],
        ['a batch key that is not a number', { vw_meta: { version: 2 }, vw_0: ['w' + id + ':abc'], vw_x: [] }],
    ])('#14 sync history with %s is refused and nothing changes', async (label, sync) => {
        const shared = seed(sync);
        const page = loadSettingsPage(shared);
        const localBefore = clone(shared.local);

        await page.context.forcePullFromSync();
        await settle();

        expect(shared.local).toEqual(localBefore);
        expect(result().className).toContain('sync-result--error');
        expect(result().textContent).toMatch(/^Force pull failed: /);
    });

    test('#14 v1 entries get synthetic timestamps in order, and w/n of one video follows the sync rule', async () => {
        const later = T0 + 10 * HOUR;
        const shared = seed({
            vw_meta: { version: 2 },
            vw_0: [
                packed('n' + vid(1), later), packed('w' + vid(1), T0), // newer unwatched wins
                packed('w' + vid(2), T0), packed('n' + vid(2), T0), // a tie keeps watched
                'w' + vid(3), // no timestamp in v2: now
            ],
        });
        const page = loadSettingsPage(shared);
        const before = Date.now();

        await page.context.forcePullFromSync();
        await settle();

        const pulled = historyOf(shared.local);
        expect(Object.keys(pulled).sort()).toEqual(['n' + vid(1), 'w' + vid(2), 'w' + vid(3)].sort());
        expect(pulled['n' + vid(1)]).toBe(later);
        expect(pulled['w' + vid(2)]).toBe(T0);
        expect(pulled['w' + vid(3)]).toBeGreaterThanOrEqual(before);

        const v1 = seed({ vw_0: ['w' + vid(7), 'n' + vid(8), 'w' + vid(9)] });
        const page1 = loadSettingsPage(v1);
        const before1 = Date.now();
        await page1.context.forcePullFromSync();
        await settle();
        const pulled1 = historyOf(v1.local);
        expect(Object.keys(pulled1).sort()).toEqual(['w' + vid(7), 'n' + vid(8), 'w' + vid(9)].sort());
        // first in the batches = newest
        expect(pulled1['w' + vid(7)]).toBeGreaterThan(pulled1['n' + vid(8)]);
        expect(pulled1['n' + vid(8)]).toBeGreaterThan(pulled1['w' + vid(9)]);
        expect(pulled1['w' + vid(7)]).toBeGreaterThanOrEqual(before1);
    });

    test.each([
        ['empty', {}],
        ['meta only', { vw_meta: { version: 2 } }],
        ['empty batches', { vw_meta: { version: 2 }, vw_0: [] }],
    ])('#15 sync without history (%s): nothing is pulled and the result says so', async (label, sync) => {
        const shared = seed(sync);
        const page = loadSettingsPage(shared);
        const localBefore = clone(shared.local);

        await page.context.forcePullFromSync();
        await settle();

        expect(shared.local).toEqual(localBefore);
        expect(result().textContent).not.toMatch(/Pulled/);
        expect(result().textContent).toMatch(/no watch history/i);
        expect(result().className).toMatch(/sync-result--(warning|info)/);
    });

    test('#16 replaces local history with exactly what sync holds and keeps the other keys', async () => {
        const remote = localHistory(6);
        remote['n' + vid(2)] = remote['w' + vid(2)];
        delete remote['w' + vid(2)];
        const shared = seed(syncOf(remote, { perBatch: 2 }));
        const page = loadSettingsPage(shared);

        await page.context.forcePullFromSync();
        await settle();

        expect(historyOf(shared.local)).toEqual(remote);
        expect(shared.local.settings_cache).toEqual({ a: 1 });
        expect(shared.local.vw_last_cleared).toBe(5);
        expect(memoryHistory(page)).toEqual(remote);
        expect(junkKeys(shared.local)).toEqual([]);
        expect(result().textContent).toBe('Pulled 6 videos from sync storage');
        expect(result().className).toContain('sync-result--success');
        expect(document.getElementById('local-video-count').textContent).toBe('6');
        // built from the snapshot it validated: one read of sync before it writes
        const firstWrite = shared.calls.findIndex(call => call.context === 'settings' && call.method === 'set');
        expect(shared.calls.slice(0, firstWrite).filter(call =>
            call.context === 'settings' && call.area === 'sync' && call.method === 'get')).toHaveLength(1);
    });

    test('#16 applies a newer clear sentinel from sync', async () => {
        const remote = localHistory(3);
        const shared = seed(syncOf(remote, { meta: { version: 2, clearedAt: T0 - 100 * HOUR } }));
        const page = loadSettingsPage(shared);

        await page.context.forcePullFromSync();
        await settle();

        expect(historyOf(shared.local)).toEqual(remote);
        expect(shared.local.vw_last_cleared).toBe(T0 - 100 * HOUR);
    });

    test('#17 a failing write to storage.local keeps the original history and shows an error', async () => {
        const remote = localHistory(6);
        const local = localHistory(4, { start: 100 });
        const shared = seed(syncOf(remote), local);
        const page = loadSettingsPage(shared);
        await page.context.loadWatchedVideos();
        await settle();
        const localBefore = clone(shared.local);
        const logStart = shared.log.length;
        shared.faults.push({
            match: call => call.context === 'settings' && call.area === 'local' && call.method === 'set',
            message: 'quota',
        });
        // loadWatchedVideos() above already merged sync into local; pull from different history
        const fresh = localHistory(3, { start: 300 });
        shared.sync = syncOf(fresh);

        await page.context.forcePullFromSync();
        await settle();

        expect(shared.local).toEqual(localBefore);
        expect(memoryHistory(page)).toEqual(historyOf(shared.local));
        expect(result().textContent).toBe('Force pull failed: quota');
        expect(result().textContent).not.toMatch(/Pulled/);
        const oldKeys = historyKeys(localBefore);
        for (const snapshot of shared.log.slice(logStart)) {
            const keys = historyKeys(snapshot.local);
            const hasOld = oldKeys.every(key => keys.includes(key));
            const hasNew = Object.keys(fresh).every(key => keys.includes(key));
            expect(hasOld || hasNew).toBe(true);
        }
    });

    test('#17 at no point is local history emptier than the old and the new state', async () => {
        const remote = localHistory(6);
        const shared = seed(syncOf(remote));
        const page = loadSettingsPage(shared);
        const oldKeys = historyKeys(shared.local);
        const logStart = shared.log.length;

        await page.context.forcePullFromSync();
        await settle();

        for (const snapshot of shared.log.slice(logStart)) {
            const keys = historyKeys(snapshot.local);
            expect(oldKeys.every(key => keys.includes(key)) || Object.keys(remote).every(key => keys.includes(key))).toBe(true);
        }
        expect(historyOf(shared.local)).toEqual(remote);
    });

    test('#18 a second context takes the pulled history and does not sync back what Force Pull removed', async () => {
        const remote = localHistory(6);
        const local = localHistory(4, { start: 100 });
        const shared = seed({}, local);
        const tab = await loadTab(shared);
        expect(memoryHistory(tab)).toEqual(local);
        shared.sync = syncOf(remote);
        const page = loadSettingsPage(shared);

        await page.context.forcePullFromSync();
        await settle();

        expect(memoryHistory(tab)).toEqual(remote);
        expect(await tabSyncs(shared, tab)).toBeGreaterThan(0);
        expect(syncEntries(shared.sync).some(entry => entry.startsWith('w' + vid(100)))).toBe(false);
        expect(historyOf(shared.local)).toEqual(remote);
    });

    test('#18 a second context\'s pending throttled sync is cancelled', async () => {
        const remote = localHistory(6);
        const local = localHistory(4, { start: 100 });
        const shared = seed({}, local);
        const tab = await loadTab(shared);
        shared.sync = syncOf(remote);
        // a sync throttled for later
        tab.run('lastSyncUpdate = Date.now()');
        tab.context.syncWatchedVideos();
        const page = loadSettingsPage(shared);

        await page.context.forcePullFromSync();
        await settle();
        await new Promise(resolve => setTimeout(resolve, 1100));
        await settle();

        expect(syncEntries(shared.sync).some(entry => entry.startsWith('w' + vid(100)))).toBe(false);
        expect(historyOf(shared.local)).toEqual(remote);
    });
});

describe('D. Export / import', () => {
    function pageWith(local, sync = {}) {
        const shared = createSharedStorage({ local, sync });
        const page = loadSettingsPage(shared);
        page.context.download = jest.fn();
        return { shared, page };
    }

    async function importFile(page, text) {
        const input = document.getElementById('watched.import.file');
        Object.defineProperty(input, 'files', { value: [{ text: async () => text }], configurable: true });
        await page.context.importVideos();
        await settle();
    }

    const releaseExport = () => ({
        ['w' + vid(1)]: T0,
        ['w' + vid(2)]: T0 - HOUR,
        ['n' + vid(3)]: T0 - 2 * HOUR,
        settings_cache: { 'settings.log.level': 4 },
        vw_last_cleared: 12345,
        subs_stop_loading_older: true,
        'changelog.lastShown': '0.31.1',
    });

    test('#19 export writes only history operations and counts them', async () => {
        const { page } = pageWith({
            ...releaseExport(),
            vw_local_reset: 5,
            ['w' + vid(4)]: 'not a number',
            ['w' + vid(5)]: -1,
            layout_warning_shown: { version: '1', day: 1 },
        });

        await page.context.exportVideos();

        const json = JSON.parse(page.context.download.mock.calls[0][1]);
        expect(json).toEqual({ ['w' + vid(1)]: T0, ['w' + vid(2)]: T0 - HOUR, ['n' + vid(3)]: T0 - 2 * HOUR });
        expect(lastToast()).toEqual({ text: 'Exported 3 videos', error: false });
    });

    test('#20 a file mixing valid and invalid entries imports the valid ones, legacy ids as watched', async () => {
        const { shared, page } = pageWith({});
        await importFile(page, JSON.stringify({
            ['w' + vid(1)]: T0,
            [vid(2)]: T0 - HOUR, // legacy
            ['w' + vid(3) + 'x']: T0,
            wshort: T0,
            ['w' + vid(4)]: 'x',
        }));

        expect(historyOf(shared.local)).toEqual({ ['w' + vid(1)]: T0, ['w' + vid(2)]: T0 - HOUR });
        expect(Object.keys(shared.local).filter(key => !HISTORY_KEY.test(key))).toEqual([]);
        expect(lastToast().text).toMatch(/^Imported 2 videos/);
    });

    test('#21 a 12-character key that does not start with w or n is ignored and does not delete a stored video', async () => {
        const { shared, page } = pageWith({ wv0000000000: T0 });
        await importFile(page, JSON.stringify({ xv0000000000: T0 + HOUR, ['w' + vid(5)]: T0 }));

        expect(shared.local.wv0000000000).toBe(T0);
        expect(shared.local).not.toHaveProperty('xv0000000000');
        expect(lastToast().text).toMatch(/^Imported 1 video/);
    });

    test('#22 an export of the current release imports cleanly without its extra keys', async () => {
        const { shared, page } = pageWith({ settings_cache: { mine: true }, vw_last_cleared: 99 });
        await importFile(page, JSON.stringify(releaseExport()));

        expect(historyOf(shared.local)).toEqual({ ['w' + vid(1)]: T0, ['w' + vid(2)]: T0 - HOUR, ['n' + vid(3)]: T0 - 2 * HOUR });
        expect(shared.local.settings_cache).toEqual({ mine: true });
        expect(shared.local.vw_last_cleared).toBe(99);
        expect(shared.local).not.toHaveProperty('subs_stop_loading_older');
        expect(shared.local).not.toHaveProperty('changelog.lastShown');
        expect(lastToast()).toEqual({ text: 'Imported 3 videos successfully', error: false });
    });

    test('#23 entries whose timestamp is not a finite number above 0 are ignored', async () => {
        const { shared, page } = pageWith({});
        await importFile(page, '{"w' + vid(1) + '": 1e309, "w' + vid(2) + '": "5", "w' + vid(3) + '": null, ' +
            '"w' + vid(4) + '": true, "w' + vid(5) + '": -5, "w' + vid(6) + '": 0, "w' + vid(7) + '": ' + T0 + '}');

        expect(historyOf(shared.local)).toEqual({ ['w' + vid(7)]: T0 });
        expect(lastToast().text).toMatch(/^Imported 1 video/);
    });

    test('#24 an import does not override a newer opposite operation, whatever the key order', async () => {
        const { shared, page } = pageWith({ ['w' + vid(1)]: 100000 });
        await importFile(page, JSON.stringify({ ['n' + vid(1)]: 1000 }));
        expect(historyOf(shared.local)).toEqual({ ['w' + vid(1)]: 100000 });

        for (const order of [['w', 'n'], ['n', 'w']]) {
            const { shared: s, page: p } = pageWith({});
            const file = {};
            const ts = { w: T0, n: T0 + HOUR };
            for (const op of order) file[op + vid(2)] = ts[op];
            await importFile(p, JSON.stringify(file));
            expect(historyOf(s.local)).toEqual({ ['n' + vid(2)]: T0 + HOUR });
            expect(lastToast().text).toMatch(/^Imported 1 video/);
        }
    });

    test.each([
        ['not JSON', '{oops', 'Error parsing import file'],
        ['an array', '[1, 2]', 'Error parsing import file'],
        ['null', 'null', 'Error parsing import file'],
        ['a number', '42', 'Error parsing import file'],
        ['no importable entry', JSON.stringify({ settings_cache: {}, foo: 1 }), 'contains no watched videos'],
    ])('#25 a file that is %s changes nothing and shows an error', async (label, text, message) => {
        const local = { ['w' + vid(1)]: T0, settings_cache: { a: 1 } };
        const { shared, page } = pageWith(local);
        await importFile(page, text);

        expect(shared.local).toEqual(local);
        expect(syncWrites(shared, 'settings')).toEqual([]);
        expect(lastToast().error).toBe(true);
        expect(lastToast().text).toContain(message);
    });
});

describe('Review findings', () => {
    test('#16 Force Pull and Clear keep storage.local keys that only look like history', async () => {
        const remote = localHistory(3);
        const other = { 'custom.pref': true, 'widget.state': { a: 1 }, 'nope.nope.no': 5 };
        const shared = createSharedStorage({ local: { ...localHistory(5, { start: 50 }), ...other }, sync: syncOf(remote) });
        const page = loadSettingsPage(shared);

        await page.context.forcePullFromSync();
        await settle();
        expect(historyOf(shared.local)).toEqual(remote);
        expect(shared.local).toMatchObject(other);

        await clearAll(page, 'both');
        expect(historyKeys(shared.local)).toEqual([]);
        expect(shared.local).toMatchObject(other);
    });

    test('#17 a failing write keeps the original timestamps of videos that are also in sync', async () => {
        const local = { ['w' + vid(1)]: T0 + 50 * HOUR, ['w' + vid(900)]: T0 };
        const remote = { ...localHistory(600) };
        const shared = createSharedStorage({ local, sync: syncOf(remote, { perBatch: 300 }) });
        const page = loadSettingsPage(shared);
        shared.faults.push({
            match: call => call.context === 'settings' && call.area === 'local' && call.method === 'set',
            message: 'quota',
        });

        await page.context.forcePullFromSync();
        await settle();

        expect(historyOf(shared.local)).toEqual(local);
        expect(result().textContent).toBe('Force pull failed: quota');
        // the new history goes in with one write
        expect(shared.calls.filter(call => call.context === 'settings' && call.area === 'local' && call.method === 'set')).toHaveLength(1);
    });

    test('#14 the same operation listed twice keeps its newer time, whatever the order', async () => {
        const op = 'w' + vid(1);
        const opposite = 'n' + vid(1);
        const shared = createSharedStorage({
            local: {},
            sync: { vw_meta: { version: 2 }, vw_0: [packed(op, T0), packed(op, T0 + 2 * HOUR), packed(opposite, T0 + HOUR)] },
        });
        const page = loadSettingsPage(shared);

        await page.context.forcePullFromSync();
        await settle();

        expect(historyOf(shared.local)).toEqual({ [op]: T0 + 2 * HOUR });
    });

    test('#23 a timestamp under one second is ignored, so every import can be pulled back from sync', async () => {
        const shared = createSharedStorage();
        const page = loadSettingsPage(shared);
        Object.defineProperty(document.getElementById('watched.import.file'), 'files', {
            configurable: true,
            value: [{ text: async () => JSON.stringify({ ['w' + vid(1)]: 1, ['w' + vid(2)]: 999, ['w' + vid(3)]: 1000 }) }],
        });

        await page.context.importVideos();
        await settle();

        expect(historyOf(shared.local)).toEqual({ ['w' + vid(3)]: 1000 });
        expect(() => page.context.parseSyncHistory(clone(shared.sync))).not.toThrow();
    });

    test.each(['set', 'remove'])('#24 an import whose storage.local %s fails does not delete the stored operation or report success', async (method) => {
        const stored = { ['w' + vid(1)]: T0 };
        const shared = createSharedStorage({ local: stored, sync: syncOf(stored) });
        const page = loadSettingsPage(shared);
        Object.defineProperty(document.getElementById('watched.import.file'), 'files', {
            configurable: true,
            value: [{ text: async () => JSON.stringify({ ['n' + vid(1)]: T0 + HOUR }) }],
        });
        shared.faults.push({
            match: call => call.context === 'settings' && call.area === 'local' && call.method === method,
            message: 'quota',
        });

        await page.context.importVideos();
        await settle();

        expect(historyOf(shared.local)).toEqual(stored);
        expect(memoryHistory(page)).toEqual(stored);
        expect(syncEntries(shared.sync)).toEqual([packed('w' + vid(1), T0)]);
        expect(lastToast().error).toBe(true);
    });

    test('#24 an import does nothing when the history cannot be read', async () => {
        const stored = { ['w' + vid(1)]: T0 + HOUR };
        const shared = createSharedStorage({ local: stored, sync: syncOf(stored) });
        const page = loadSettingsPage(shared);
        await page.context.loadWatchedVideos();
        await settle();
        Object.defineProperty(document.getElementById('watched.import.file'), 'files', {
            configurable: true,
            value: [{ text: async () => JSON.stringify({ ['n' + vid(1)]: T0 + 2 * HOUR }) }],
        });
        shared.faults.push({
            match: call => call.context === 'settings' && call.area === 'local' && call.method === 'get' && call.arg === null,
            message: 'read failed',
        });

        await page.context.importVideos();
        await settle();

        expect(historyOf(shared.local)).toEqual(stored);
        expect(lastToast().error).toBe(true);
    });

    test('#4 Clear Oldest does nothing when the history cannot be read', async () => {
        const local = localHistory(5);
        const shared = createSharedStorage({ local, sync: syncOf(local) });
        const page = loadSettingsPage(shared);
        await page.context.loadWatchedVideos();
        await settle();
        shared.faults.push({
            match: call => call.context === 'settings' && call.area === 'local' && call.method === 'get' && call.arg === null,
            message: 'read failed',
        });
        document.getElementById('clear-oldest-count').value = '2';

        await page.context.clearOldestVideosHandler();
        await settle();

        expect(historyOf(shared.local)).toEqual(local);
        expect(result().textContent).toMatch(/^Failed to clear videos: /);
    });

    test.each(['both', 'sync', 'propagate'])('#9 %s: a batch another context adds after the page read sync does not outlive the clear', async (scope) => {
        const local = localHistory(30);
        const shared = createSharedStorage({ local, sync: syncOf(local) });
        const page = loadSettingsPage(shared);
        const late = packed('w' + remoteVid(1), T0);
        // after the page's read of sync storage, before its first write to it
        shared.hooks.push({
            match: call => call.context === 'settings' && call.area === 'sync' && call.method !== 'get',
            fn: () => { shared.sync.vw_3 = [late]; },
        });
        const logStart = shared.log.length;

        await clearAll(page, scope);

        expect(lastToast().error).toBe(false);
        expect(syncEntries(shared.sync)).toEqual([]);
        for (const snapshot of shared.log.slice(logStart)) {
            // never packed batches without vw_meta, never the new sentinel next to a batch
            if (syncEntries(snapshot.sync).length > 0) {
                expect(snapshot.sync.vw_meta).toEqual({ version: 2 });
            }
        }
    });

    test('#18 a context that writes the old history to sync during the pull: Force Pull does not report success', async () => {
        const remote = localHistory(3);
        const local = { ...remote, ...localHistory(4, { start: 100 }) };
        const shared = createSharedStorage({ local, sync: syncOf(remote) });
        const tab = await loadTab(shared);
        const page = loadSettingsPage(shared);
        // local is replaced; before the other contexts are told, the tab syncs what it has in memory
        shared.hooks.push({
            match: call => call.context === 'settings' && call.area === 'local' && call.method === 'set' && 'vw_local_reset' in call.arg,
            fn: () => tabSyncs(shared, tab),
        });

        await page.context.forcePullFromSync();
        await settle();

        expect(result().textContent).toMatch(/^Force pull failed: /);
        expect(result().textContent).not.toMatch(/Pulled/);
    });
});
