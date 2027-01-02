#!/usr/bin/env node
/*
 * Benchmark of the watch history (#172): how long a page is busy with loading it, with a mark and with
 * another tab's mark, what the background's writer does for it, and how many storage calls it takes.
 * Not part of the extension: it loads the scripts from a checkout into Node vm contexts with a small
 * storage mock.
 *
 *   node tools/bench/sync-storage.js [repo-root]
 *
 * It runs on both layouts, for "before" and "after": a checkout with historyCore.js, where the writer is
 * in the background (pages/historyWriter.js), and one from before it, where every page merges and writes
 * by itself. The mock answers storage calls asynchronously and fires onChanged like the browsers do, but
 * has no IPC cost: the times are CPU work. "page" is what a YouTube tab does, "writer" what the
 * background does.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { performance } = require('perf_hooks');

const root = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
const hasWriter = fs.existsSync(path.join(root, 'historyCore.js'));
const read = files => files.map(file => fs.readFileSync(path.join(root, file), 'utf8')).join('\n');
const pageSource = read(hasWriter ? ['util.js', 'historyCore.js', 'common.js'] : ['util.js', 'common.js']);
const writerSource = hasWriter ? read(['historyCore.js', 'pages/historyWriter.js']) : null;

const HOUR = 3600 * 1000;
const T0 = Date.UTC(2026, 0, 1);

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

// One profile: a sync/local store pair shared by its contexts
function createStores(local = {}, sync = {}) {
    return { local: clone(local), sync: clone(sync), contexts: [] };
}

// A context (a tab, or the background's writer) with its own API object and counters. Its listeners'
// work, with everything that follows from it before the next task, is added up in busy.
function loadContext(stores, source) {
    const self = { counts: {}, busy: 0, onChanged: [], onMessage: [] };
    const count = (area, method, keys) => {
        const name = area + '.' + method + (method === 'get' && keys === null ? '(all)' : '');
        self.counts[name] = (self.counts[name] || 0) + 1;
    };
    const area = name => ({
        QUOTA_BYTES: name === 'sync' ? 102400 : undefined,
        get(keys, callback) {
            count(name, 'get', keys);
            const store = stores[name];
            const items = keys === null ? clone(store)
                : Object.fromEntries([].concat(keys).filter(key => key in store).map(key => [key, clone(store[key])]));
            Promise.resolve().then(() => callback(items));
        },
        set(items, callback) {
            count(name, 'set');
            change(name, Object.entries(clone(items)));
            if (callback) Promise.resolve().then(callback);
        },
        remove(keys, callback) {
            count(name, 'remove');
            change(name, [].concat(keys).map(key => [key, undefined]));
            if (callback) Promise.resolve().then(callback);
        },
    });
    const change = (name, entries) => {
        const store = stores[name];
        const changes = {};
        for (const [key, newValue] of entries) {
            const oldValue = store[key];
            if (JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
            changes[key] = { oldValue, newValue };
            if (newValue === undefined) delete store[key];
            else store[key] = newValue;
        }
        if (Object.keys(changes).length === 0) return;
        for (const other of stores.contexts) {
            setTimeout(() => other.work(() => other.onChanged.forEach(listener => listener(clone(changes), name))), 0);
        }
    };
    // the microtasks a task leaves are all done before the next one
    self.work = task => {
        const start = performance.now();
        setImmediate(() => { self.busy += performance.now() - start; });
        task();
    };
    const event = () => ({ addListener() {} });
    const browser = {
        storage: { sync: area('sync'), local: area('local'), onChanged: { addListener: listener => self.onChanged.push(listener) } },
        runtime: {
            id: 'bench', lastError: null, getURL: file => 'ext://' + file, onInstalled: event(), onStartup: event(),
            onMessage: { addListener: listener => self.onMessage.push(listener) },
            // to the writer; the pages here don't need its answer
            sendMessage: async message => {
                stores.contexts.filter(other => other !== self).forEach(other =>
                    setTimeout(() => other.work(() => other.onMessage.forEach(listener => listener(message, { id: 'bench', url: '' }, () => {}))), 0));
            },
        },
        alarms: { create() {}, clear() {}, onAlarm: event() },
    };
    const context = { browser, console, setTimeout, clearTimeout, Date, Promise, JSON, settings: {} };
    context.window = { location: { pathname: '/feed/subscriptions' } };
    vm.createContext(context);
    vm.runInContext(source, context);
    stores.contexts.push(self);
    self.context = context;
    self.run = code => vm.runInContext(code, context);
    self.reset = () => { self.counts = {}; self.busy = 0; };
    return self;
}

const videoId = (i, prefix = 'v') => prefix + String(i).padStart(11 - prefix.length, '0');

function history(count, prefix) {
    const local = {};
    for (let i = 0; i < count; i++) local['w' + videoId(i, prefix)] = T0 - i * HOUR;
    return local;
}

function median(values) {
    return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

// The writer of a profile, whose passes run only when asked (runPass)
function loadWriter(stores) {
    const writer = loadContext(stores, writerSource);
    writer.run('clearTimeout(passTimer); passTimer = null; requestPass = () => {};');
    writer.pass = () => writer.run('loadWriterState().then(() => runPass({ isCommand: true }))');
    return writer;
}

// The page writes sync by itself, now rather than after the throttle
async function syncFromPage(tab) {
    tab.run('lastSyncUpdate = 0');
    return tab.context.syncWatchedVideos();
}

// A profile whose stores are in sync, with a tab that has loaded the history (and a writer)
async function start(count, tabs = 1) {
    const stores = createStores(history(count), { settings: { 'settings.log.level': 1 } });
    const writer = hasWriter ? loadWriter(stores) : null;
    const pages = Array.from({ length: tabs }, () => loadContext(stores, pageSource));
    for (const page of pages) await page.context.loadWatchedVideos();
    if (hasWriter) await writer.pass();
    else await syncFromPage(pages[0]);
    await settle(30);
    [writer, ...pages].filter(Boolean).forEach(context => context.reset());
    return { stores, writer, pages };
}

async function timed(task) {
    const begin = performance.now();
    await task();
    return performance.now() - begin;
}

const syncedCount = stores => Object.keys(stores.sync).filter(key => /^vw_\d+$/.test(key)).reduce((sum, key) => sum + stores.sync[key].length, 0);

// The page's load with nothing new, as on opening a feed
async function benchLoad(count, reps) {
    const { pages: [tab] } = await start(count);
    const times = [];
    for (let i = 0; i < reps; i++) {
        times.push(await timed(() => tab.context.loadWatchedVideos()));
        await settle(1);
    }
    return median(times);
}

// One mark: the page's part until it is stored (before the writer: until it is in sync), the writer's
// pass, and what another open tab does about it
async function benchMark(count, reps) {
    const times = { page: [], writer: [], other: [] };
    let stores;
    for (let i = 0; i < reps; i++) {
        const profile = await start(count, 2);
        const { writer, pages: [tab, other] } = profile;
        stores = profile.stores;
        times.page.push(await timed(async () => {
            const stored = tab.context.watchVideo(videoId(i, 'NEW'));
            await (hasWriter ? stored : syncFromPage(tab));
        }));
        if (hasWriter) times.writer.push(await timed(() => writer.pass()));
        await settle(30);
        times.other.push(other.busy);
    }
    return { page: median(times.page), writer: hasWriter ? median(times.writer) : null, other: median(times.other), synced: syncedCount(stores) };
}

// Catch-up: sync holds videos from another device that this one doesn't know yet
async function benchCatchUp(count) {
    const { stores: { sync } } = await start(count);
    const stores = createStores({}, sync);
    const tab = loadContext(stores, pageSource);
    const writer = hasWriter ? loadWriter(stores) : null;
    let page = await timed(() => tab.context.loadWatchedVideos());
    let work = null;
    if (hasWriter) {
        await settle(5);
        tab.reset();
        work = await timed(() => writer.pass());
        await settle(30);
        page += tab.busy;
    }
    const { counts } = writer || tab;
    const known = tab.run('Object.keys(watchedVideos).filter(key => key.length === 12).length');
    return { page, writer: work, 'local.set': counts['local.set'] || 0, 'local.remove': counts['local.remove'] || 0, 'local.get': (counts['local.get'] || 0) + (counts['local.get(all)'] || 0), known };
}

// "Mark all as watched": 30 cards in the same tick
async function benchMarkAll(count, cards) {
    const { stores, writer, pages: [tab] } = await start(count);
    if (!hasWriter) tab.run('lastSyncUpdate = 0');
    const page = await timed(() => Promise.all(Array.from({ length: cards }, (_, i) => {
        const stored = tab.context.watchVideo(videoId(i, 'ALL'));
        return hasWriter ? stored : tab.context.syncWatchedVideos();
    })));
    const work = hasWriter ? await timed(() => writer.pass()) : null;
    // any trailing throttled write
    await settle(1200);
    return {
        page, writer: work, 'page local calls': (tab.counts['local.set'] || 0) + (tab.counts['local.remove'] || 0),
        'sync.set': (writer || tab).counts['sync.set'], synced: (JSON.stringify(stores.sync).match(/wALL/g) || []).length,
    };
}

// Two tabs: 20 marks in the first, then a setting changes. How often each reads the whole history again.
async function benchReloads(count) {
    const { stores, writer, pages: [a, b] } = await start(count, 2);
    for (let i = 0; i < 20; i++) {
        const stored = a.context.watchVideo(videoId(i, 'MRK'));
        await (hasWriter ? stored.then(() => writer.pass()) : syncFromPage(a));
        await settle(30);
    }
    const reads = tab => (tab.counts['local.get(all)'] || 0) + (tab.counts['sync.get(all)'] || 0);
    const onMarks = [reads(a), reads(b)];
    const busy = b.busy;
    loadContext(stores, pageSource).context.browser.storage.sync.set({ settings: { a: 2 } });
    await settle(50);
    const marked = tab => tab.run('Object.keys(watchedVideos).filter(key => key.startsWith("wMRK")).length');
    return {
        'full reads on marks (tab A, tab B)': onMarks.join(', '), 'on a setting': [reads(a) - onMarks[0], reads(b) - onMarks[1]].join(', '),
        'marks known': [marked(a), marked(b)].join(', '), 'tab B busy': busy,
    };
}

const cell = value => (value === null || value === undefined ? '-' : typeof value === 'number' && !Number.isInteger(value) ? value.toFixed(2) + ' ms' : String(value));
function table(title, rows) {
    const columns = Object.keys(rows[0]);
    const lines = [columns, ...rows.map(row => columns.map(column => cell(row[column])))];
    const widths = columns.map((_, i) => Math.max(...lines.map(line => line[i].length)));
    console.log('\n' + title);
    lines.forEach(line => console.log('  ' + line.map((text, i) => text.padStart(widths[i])).join(' | ')));
}

(async () => {
    console.log('root: ' + root + ' (' + (hasWriter ? 'the background writes' : 'every page writes') + ')');

    const loads = [];
    const marks = [];
    for (const entries of [500, 2000, 4090, 6000]) {
        loads.push({ entries, page: await benchLoad(entries, 25) });
        marks.push({ entries, ...await benchMark(entries, 15) });
    }
    table('Loading the history, nothing new (median)', loads);
    table('One mark (median; other: work of another open tab; synced: entries in sync afterwards)', marks);

    const catchUps = [];
    for (const entries of [500, 2000, 4090]) catchUps.push({ entries, ...await benchCatchUp(entries) });
    table('Catching up with another device (all entries new here), storage.local calls', catchUps);

    table('Mark all as watched, 30 cards, 2000 videos already watched', [await benchMarkAll(2000, 30)]);
    table('Another tab: 20 marks in tab A, then one setting changes (2000 videos)', [await benchReloads(2000)]);
})();
