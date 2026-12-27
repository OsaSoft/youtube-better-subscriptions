/**
 * Shared by the audit scenarios: watch history as the extension stores it.
 */

const fs = require('fs');
const path = require('path');
const { DEFAULT_NOW } = require('..');

const SECOND = 1000;
const HOUR = 3600 * SECOND;
// the world's start time; a whole second, like every timestamp here
const T0 = DEFAULT_NOW;

const PREFIX = 'osasoft-better-subscriptions_';
const FEED_URL = 'https://www.youtube.com/feed/subscriptions';
const WATCH_URL = 'https://www.youtube.com/watch?v=';

const HISTORY_KEY = /^[wn][A-Za-z0-9_-]{11}$/;

// 11-character video ids: v0000000000, v0000000001, ...
const vid = i => 'v' + String(i).padStart(10, '0');

// n videos watched an hour apart, the first one most recently: {wVIDEO: timestamp}
function localHistory(n, { start = 0, newest = T0 - HOUR } = {}) {
    const history = {};
    for (let i = start; i < start + n; i++) {
        history['w' + vid(i)] = newest - (i - start) * HOUR;
    }
    return history;
}

// an entry of a sync batch: the operation and its time in base-36 seconds
const packed = (operation, ms) => operation + ':' + Math.floor(ms / SECOND).toString(36);

// storage.sync in the v2 format for a history, newest first, perBatch entries per batch
function syncOf(history, { perBatch = 10, meta = { version: 2 } } = {}) {
    const operations = Object.keys(history).sort((a, b) => history[b] - history[a]);
    const sync = meta ? { vw_meta: meta } : {};
    for (let i = 0; i * perBatch < operations.length; i++) {
        sync['vw_' + i] = operations.slice(i * perBatch, (i + 1) * perBatch).map(operation => packed(operation, history[operation]));
    }
    return sync;
}

// The watch history a storage.local snapshot holds: {operation: timestamp}
function historyOf(local) {
    return Object.fromEntries(Object.keys(local).filter(key => HISTORY_KEY.test(key)).sort().map(key => [key, local[key]]));
}

// The operations a storage.sync snapshot holds, without their timestamps, sorted
function syncOperations(sync) {
    return Object.keys(sync)
        .filter(key => /^vw_\d+$/.test(key) && Array.isArray(sync[key]))
        .flatMap(key => sync[key])
        .map(entry => String(entry).split(':')[0])
        .sort();
}

// {operation: timestamp in ms} of a storage.sync snapshot
function syncHistory(sync) {
    const history = {};
    for (const key of Object.keys(sync)) {
        if (/^vw_\d+$/.test(key) && Array.isArray(sync[key])) {
            for (const entry of sync[key]) {
                const [operation, time] = String(entry).split(':');
                history[operation] = parseInt(time, 36) * SECOND;
            }
        }
    }
    return history;
}

// Keys that look like history but aren't: packed entries stored as keys and the like
const junkKeys = store => Object.keys(store).filter(key => !HISTORY_KEY.test(key) && /^[wn]?[A-Za-z0-9_-]{11}(:.*)?$/.test(key));

// The history a context has in memory
const memoryHistory = context => historyOf(context.get('watchedVideos'));

const fixture = name => fs.readFileSync(path.join(__dirname, '../../fixtures', name), 'utf8');

// The card of a video in a feed, and the extension's buttons on it
const card = (tab, videoId) => {
    const link = tab.$(`a[href*="${videoId}"]`);
    return link ? link.closest('ytd-rich-item-renderer') : null;
};
const eye = item => item.querySelector('#' + PREFIX + 'mark-watched');
const crossedEye = item => item.querySelector('#' + PREFIX + 'mark-unwatched');
const isHidden = item => item.style.display === 'none' && item.classList.contains(PREFIX + 'hidden');
const isFaded = item => item.querySelector('.semitransparent') !== null;

module.exports = {
    SECOND, HOUR, T0, PREFIX, FEED_URL, WATCH_URL,
    vid, localHistory, packed, syncOf, historyOf, syncOperations, syncHistory, junkKeys, memoryHistory,
    fixture, card, eye, crossedEye, isHidden, isFaded,
};
