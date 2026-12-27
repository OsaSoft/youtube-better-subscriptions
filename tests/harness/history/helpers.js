/**
 * Shared by the tests of the watch history's writer (pages/historyWriter.js).
 */

const { createWorld } = require('..');
const helpers = require('../audit/helpers');

const { SECOND, FEED_URL, WATCH_URL, syncOf, historyOf, syncHistory, memoryHistory, card } = helpers;

const FEED = 'subscription-feed-2026.html';
const MINUTE = 60 * SECOND;
// a mark, or another device's change, has been through the writer by then
const SYNCED = 5 * SECOND;
const WRITER = 'history.writer';

const background = world => world.contexts.find(context => context.kind === 'background');
async function openFeed(world, name, options = {}) {
    const tab = await world.openTab(FEED_URL, { name, fixture: FEED, ...options });
    await world.settle();
    return tab;
}
const openWatchPage = (world, videoId, options = {}) => world.openTab(WATCH_URL + videoId, options);

// What the buttons on a card do
const mark = (tab, videoId) => tab.click(card(tab, videoId).querySelector('.subs-btn-mark-watched'));
const unmark = (tab, videoId) => tab.click(card(tab, videoId).querySelector('.subs-btn-mark-unwatched'));

// The calls that change storage.sync, of any context
const syncCalls = (world, match = {}) => world.storage.ops({ area: 'sync', where: op => op.method === 'set' || op.method === 'remove', ...match });

// How often a context called each method of storage.local, after the operation with id `since`
function localCalls(world, context, since = 0) {
    const counts = {};
    for (const op of world.storage.ops({ context, area: 'local' }).filter(call => call.id > since)) {
        counts[op.method] = (counts[op.method] || 0) + 1;
    }
    return counts;
}
const lastOpId = world => Math.max(0, ...world.storage.ops().map(op => op.id));

const inWholeSeconds = history => Object.fromEntries(Object.keys(history).sort().map(key => [key, Math.floor(history[key] / SECOND) * SECOND]));

// The history must be this one in local, in sync and in the memory of the tabs
function expectSameEverywhere(world, tabs, expected) {
    const histories = [historyOf(world.storage.local), syncHistory(world.storage.sync), ...tabs.map(memoryHistory)];
    expect(histories.map(inWholeSeconds)).toEqual(histories.map(() => inWholeSeconds(expected)));
}

// --- The settings page ---

function chooseClear(settings, scope) {
    settings.click(settings.document.getElementById('watched.clear'));
    settings.fill(`input[name="clear-scope"][value="${scope}"]`, true);
    settings.click('#modal-confirm');
}

function importFile(settings, content) {
    Object.defineProperty(settings.document.getElementById('watched.import.file'), 'files', {
        configurable: true, value: [{ text: async () => JSON.stringify(content) }],
    });
    settings.click(settings.document.getElementById('watched.import'));
}

function toast(settings) {
    const last = settings.$$('#toast-container .toast').at(-1);
    return last ? { text: last.textContent, error: last.classList.contains('toast--error') } : null;
}

function result(settings) {
    const element = settings.$('#sync-result');
    const kind = /sync-result--(\w+)/.exec(element.className);
    return { text: element.textContent, kind: kind && kind[1] };
}

// --- Other devices ---

/**
 * The browser's sync between devices, each a world of its own. Key by key, like the browsers: what a
 * device changed goes to the server and from there to the others; when two changed the same key at the
 * same time, the first to be uploaded wins and the other device gets it.
 */
class SyncServer {
    constructor(...worlds) {
        this.devices = worlds.map(world => ({ world, known: SyncServer.snapshot(world), inbox: [] }));
    }

    static snapshot(world) {
        return Object.fromEntries(Object.entries(world.storage.sync).map(([key, value]) => [key, JSON.stringify(value)]));
    }

    // Takes what the devices changed and queues it for the others. Returns whether there was anything.
    upload() {
        let isChanged = false;
        for (const device of this.devices) {
            const now = SyncServer.snapshot(device.world);
            for (const key of new Set([...Object.keys(now), ...Object.keys(device.known)])) {
                if (now[key] === device.known[key]) {
                    continue;
                }
                isChanged = true;
                device.known[key] = now[key];
                if (!device.inbox.some(change => change.key === key)) {
                    this.devices.filter(other => other !== device).forEach(other => other.inbox.push({ key, value: now[key] }));
                }
            }
        }
        return isChanged;
    }

    // Delivers what is queued, one key at a time, in the order of a sort function if there is one
    async deliver({ order = null, between = 0 } = {}) {
        for (const device of this.devices) {
            const changes = device.inbox.splice(0);
            if (order) {
                changes.sort(order);
            }
            for (const { key, value } of changes) {
                device.known[key] = value;
                device.world.storage.remoteChange(value === undefined ? { remove: [key] } : { set: { [key]: JSON.parse(value) } });
                await device.world.advance(between);
            }
        }
    }

    // Lets the devices run and exchange until nothing changes any more. Returns how many rounds it took.
    async run({ rounds = 20, ...delivery } = {}) {
        for (let round = 0; round < rounds; round++) {
            // to the same time: a delivery takes one longer than the other
            const until = Math.max(...this.devices.map(({ world }) => world.now())) + 2 * SYNCED;
            for (const { world } of this.devices) {
                await world.advance(until - world.now());
            }
            if (!this.upload()) {
                return round;
            }
            await this.deliver(delivery);
        }
        throw new Error('The devices never came to rest');
    }
}

// A device on a version from before the writer: it rewrites every batch from what it has in memory
function oldVersionWrites(world, history, meta = { version: 2 }) {
    const sync = syncOf(history, { perBatch: 300, meta });
    const stale = Object.keys(world.storage.sync).filter(key => key.startsWith('vw_') && !(key in sync));
    world.storage.remoteChange({ set: sync, remove: stale });
}

module.exports = {
    ...helpers, createWorld, FEED, MINUTE, SYNCED, WRITER,
    background, openFeed, openWatchPage, mark, unmark, syncCalls, localCalls, lastOpId, inWholeSeconds,
    expectSameEverywhere, chooseClear, importFile, toast, result, SyncServer, oldVersionWrites,
};
