#!/usr/bin/env node
/*
 * Benchmark for #172: how long the watch-history sync blocks the page, and how often storage.onChanged
 * reloads the whole history. Not part of the extension: it loads util.js and common.js from a checkout
 * into a Node vm with a small storage mock.
 *
 *   node tools/bench/sync-storage.js [repo-root]
 *
 * Run it against a master checkout for the "before" numbers and against the fix for "after". The mock
 * answers storage calls asynchronously and fires onChanged for set and remove, like the browsers do,
 * but it has no IPC cost, so the times are the CPU work done on the page.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { performance } = require('perf_hooks');

const root = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
const source = ['util.js', 'common.js'].map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');

const HOUR = 3600 * 1000;
const T0 = Date.UTC(2026, 0, 1);

// One sync/local store pair shared by every "tab"; each tab gets its own API object with its own counters
function createStores() {
    return { sync: {}, local: {}, listeners: [] };
}

function createBrowser(stores) {
    const counts = { syncGetAll: 0, localGetAll: 0, syncSet: 0, syncRemove: 0, localSet: 0, localRemove: 0 };
    const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
    const get = (store, keys) => {
        if (keys === null) return clone(store);
        const list = typeof keys === 'string' ? [keys] : keys;
        const out = {};
        for (const k of list) if (k in store) out[k] = clone(store[k]);
        return out;
    };
    const later = fn => Promise.resolve().then(fn);
    const notify = changes => {
        if (Object.keys(changes).length === 0) return;
        for (const l of stores.listeners) setTimeout(() => l(clone(changes), 'sync'), 0);
    };
    const area = name => ({
        get(keys, cb) {
            if (keys === null) counts[name === 'sync' ? 'syncGetAll' : 'localGetAll']++;
            const r = get(stores[name], keys);
            later(() => cb(r));
        },
        set(items, cb) {
            const changes = {};
            for (const k in items) {
                const oldValue = stores[name][k];
                if (JSON.stringify(oldValue) !== JSON.stringify(items[k])) {
                    changes[k] = { oldValue: clone(oldValue), newValue: clone(items[k]) };
                }
                stores[name][k] = clone(items[k]);
            }
            if (name === 'local') counts.localSet++;
            if (name === 'sync') {
                counts.syncSet++;
                notify(changes);
            }
            if (cb) later(cb);
        },
        remove(keys, cb) {
            const changes = {};
            for (const k of [].concat(keys)) {
                if (k in stores[name]) changes[k] = { oldValue: clone(stores[name][k]) };
                delete stores[name][k];
            }
            if (name === 'local') counts.localRemove++;
            if (name === 'sync') {
                counts.syncRemove++;
                notify(changes);
            }
            if (cb) later(cb);
        },
    });
    const browser = {
        storage: {
            sync: area('sync'),
            local: area('local'),
            onChanged: { addListener: l => stores.listeners.push(l), removeListener() {} },
        },
        runtime: { lastError: null },
    };
    return { browser, counts };
}

function loadTab(stores) {
    const { browser, counts } = createBrowser(stores);
    const context = { browser, console, setTimeout, clearTimeout, Date, Promise, JSON, settings: {} };
    context.window = { location: { pathname: '/feed/subscriptions' } };
    vm.createContext(context);
    vm.runInContext(source, context);
    const run = code => vm.runInContext(code, context);
    return { context, counts, run };
}

const settle = (ms = 20) => new Promise(r => setTimeout(r, ms));

function videoId(i) {
    return String(i).padStart(11, '0').replace(/^0/, 'v');
}

function history(count) {
    const local = {};
    for (let i = 0; i < count; i++) local['w' + videoId(i)] = T0 - i * HOUR;
    return local;
}

function median(xs) {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
}

// Time of one syncWatchedVideos() run with `count` videos, from the call until its promise settles
async function benchSync(count, reps) {
    const times = [];
    let synced;
    for (let r = 0; r < reps; r++) {
        const stores = createStores();
        stores.local = history(count);
        stores.sync = { settings: { 'settings.log.level': 1 } };
        const tab = loadTab(stores);
        await tab.context.loadWatchedVideos();
        await settle(5);
        tab.run('lastSyncUpdate = 0');
        const t = performance.now();
        synced = await tab.context.syncWatchedVideos();
        times.push(performance.now() - t);
    }
    return { ms: median(times), synced };
}

// Steady state: everything in sync is already known locally, as on every onChanged reload
async function benchLoad(count, reps) {
    const stores = createStores();
    stores.local = history(count);
    stores.sync = { settings: {} };
    const tab = loadTab(stores);
    await tab.context.loadWatchedVideos();
    tab.run('lastSyncUpdate = 0');
    await tab.context.syncWatchedVideos();
    await settle();
    const times = [];
    for (let r = 0; r < reps; r++) {
        const t = performance.now();
        await tab.context.loadWatchedVideos();
        times.push(performance.now() - t);
    }
    return median(times);
}

// Catch-up: sync holds `count` videos from another device that this one doesn't know yet
async function benchCatchUp(count) {
    const source = createStores();
    source.local = history(count);
    const writer = loadTab(source);
    await writer.context.loadWatchedVideos();
    writer.run('lastSyncUpdate = 0');
    await writer.context.syncWatchedVideos();

    const stores = createStores();
    stores.sync = JSON.parse(JSON.stringify(source.sync));
    const tab = loadTab(stores);
    const t = performance.now();
    await tab.context.loadWatchedVideos();
    const ms = performance.now() - t;
    return { ms, localSet: tab.counts.localSet, localRemove: tab.counts.localRemove };
}

// "Mark all as watched": one watchVideo() + syncWatchedVideos() per card, all in the same tick
async function benchBurst(count, cards) {
    const stores = createStores();
    stores.local = history(count);
    stores.sync = { settings: {} };
    const tab = loadTab(stores);
    await tab.context.loadWatchedVideos();
    tab.run('lastSyncUpdate = 0');
    await tab.context.syncWatchedVideos();
    await settle();
    tab.run('lastSyncUpdate = 0');
    Object.assign(tab.counts, { syncGetAll: 0, syncSet: 0, syncRemove: 0, localGetAll: 0 });
    const t = performance.now();
    const calls = [];
    for (let i = 0; i < cards; i++) {
        tab.context.watchVideo('NEW' + String(i).padStart(8, '0'));
        calls.push(tab.context.syncWatchedVideos());
    }
    await Promise.all(calls);
    const ms = performance.now() - t;
    await settle(1200); // any trailing throttled run
    const syncedNew = (JSON.stringify(stores.sync).match(/wNEW/g) || []).length;
    return { ms, writes: tab.counts.syncSet, fullSyncReads: tab.counts.syncGetAll, syncedNew };
}

// Two tabs on YouTube: tab A marks 20 videos (spaced past the throttle), then the settings page
// changes one setting. Counts full history reloads (storage.local.get(null)) per tab.
async function benchReloads(count) {
    const stores = createStores();
    stores.local = history(count);
    stores.sync = { settings: { a: 1 } };
    const a = loadTab(stores);
    const b = loadTab(stores);
    await a.context.loadWatchedVideos();
    await b.context.loadWatchedVideos();
    a.run('lastSyncUpdate = 0');
    await a.context.syncWatchedVideos();
    await settle(50);
    a.counts.localGetAll = 0;
    b.counts.localGetAll = 0;
    const t = performance.now();
    for (let i = 0; i < 20; i++) {
        a.run('lastSyncUpdate = 0');
        a.context.watchVideo('MRK' + String(i).padStart(8, '0'));
        await a.context.syncWatchedVideos();
        await settle(30);
    }
    const marks = { a: a.counts.localGetAll, b: b.counts.localGetAll };
    // a setting changed on the settings page
    a.context.browser.storage.sync.set({ settings: { a: 2 } });
    await settle(50);
    const ms = performance.now() - t;
    const marked = tab => tab.run('Object.keys(watchedVideos).filter(k => k.startsWith("wMRK")).length');
    return {
        reloadsOnMarksTabA: marks.a, reloadsOnMarksTabB: marks.b,
        reloadsOnSettingTabA: a.counts.localGetAll - marks.a, reloadsOnSettingTabB: b.counts.localGetAll - marks.b,
        marksKnownTabA: marked(a), marksKnownTabB: marked(b), ms,
    };
}

(async () => {
    console.log('root: ' + root);
    console.log('\nsyncWatchedVideos(), one run (median)');
    console.log('entries | ms     | synced');
    for (const n of [500, 1000, 2000, 3000, 4090, 6000]) {
        const { ms, synced } = await benchSync(n, n > 3000 ? 9 : 15);
        console.log(String(n).padStart(7) + ' | ' + ms.toFixed(2).padStart(6) + ' | ' + synced);
    }

    console.log('\nloadWatchedVideos(), steady state (median)');
    for (const n of [500, 2000, 4090]) {
        console.log(String(n).padStart(7) + ' | ' + (await benchLoad(n, 9)).toFixed(2) + ' ms');
    }

    console.log('\nloadWatchedVideos(), catching up with another device (all entries new here)');
    for (const n of [500, 2000, 4090]) {
        console.log(String(n).padStart(7) + ' | ' + JSON.stringify(await benchCatchUp(n)));
    }

    console.log('\nMark all as watched, 30 cards in one tick, 2000 videos already watched');
    console.log(JSON.stringify(await benchBurst(2000, 30)));

    console.log('\nFull reloads from storage.onChanged: mark 20 videos in tab A, then change one setting (2000 videos)');
    console.log(JSON.stringify(await benchReloads(2000)));
})();
