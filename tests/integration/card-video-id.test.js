/**
 * The video a feed card shows comes from its link, read by route.js: only a real video id counts. A
 * card whose link names no video (an ad, a link to a playlist or channel) is never watched, has no
 * button and is never stored, whatever older versions left in storage; the other filters still apply.
 *
 * The content scripts share one context here, as in the browser, on real storage (common.js).
 *
 * @jest-environment-options {"url": "https://www.youtube.com/feed/subscriptions"}
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { loadContentScripts, readBinding } = require('../helpers/load-source');

const feedHTML = fs.readFileSync(
    path.join(__dirname, '../fixtures/subscription-feed-2026-12-cow.html'),
    'utf8'
);
const SCAN_MS = 3000;
const PROGRESS_BAR = '<yt-thumbnail-overlay-progress-bar-view-model><div class="ytThumbnailOverlayProgressBarHost' +
    'WatchedProgressBarSegment"></div></yt-thumbnail-overlay-progress-bar-view-model>';
const [ONE, TWO, THREE] = ['testCow_001', 'testCow_002', 'testCow_003'];
const NEW = 'testCow_009';
const NOT_A_VIDEO = '/playlist?list=PLnotavideo';

let ext;
const cards = {};

const isHidden = item => item.style.display === 'none' && item.classList.contains(HIDDEN_CLASS);
const isFaded = item => item.querySelector('.semitransparent') !== null || item.classList.contains('semitransparent');
const eye = item => item.querySelector('#' + MARK_WATCHED_BTN);
const crossedEye = item => item.querySelector('#' + MARK_UNWATCHED_BTN);
const buttons = item => item.querySelectorAll('.subs-btn-container');
const stored = () => readBinding(ext, 'watchedVideos');
// every history key in storage.local: only real video ids may be there
const storedKeys = () => Object.keys(browser._getLocalStore()).filter(key => /^[wn]/.test(key)).sort();
const nextScan = () => jest.advanceTimersByTime(SCAN_MS);

async function flush() {
    for (let i = 0; i < 20; i++) {
        await Promise.resolve();
    }
}

async function settle() {
    for (let i = 0; i < 3; i++) {
        await flush();
        nextScan();
    }
    await flush();
}

// Puts href in the card's video links (thumbnail and title), as YouTube does when it reuses a card
function relink(item, href) {
    item.querySelectorAll('a[data-video-link]').forEach(a => a.setAttribute('href', href));
}

// Runs action, waits past the sync throttle and checks nothing was written to sync storage
async function expectNoSyncWrite(action) {
    // a sync still pending from before goes first
    jest.advanceTimersByTime(2 * WATCHED_SYNC_THROTTLE);
    await flush();
    const writes = browser.storage.sync.set.mock.calls.length;
    await action();
    jest.advanceTimersByTime(2 * WATCHED_SYNC_THROTTLE);
    await flush();
    expect(browser.storage.sync.set.mock.calls.length).toBe(writes);
}

function expectNoButtonOrFade(item) {
    expect(buttons(item)).toHaveLength(0);
    expect(isFaded(item)).toBe(false);
}

async function start({ local = {}, hideWatched = true, html = feedHTML, links = {}, ...settings } = {}) {
    document.body.innerHTML = '<div id="end"></div>' + html;
    for (const id of [ONE, TWO, THREE]) {
        const item = document.querySelector(`a[href="/watch?v=${id}"]`).closest('ytd-rich-item-renderer');
        item.querySelectorAll(`a[href="/watch?v=${id}"]`).forEach(a => a.setAttribute('data-video-link', ''));
        cards[id] = item;
        if (links[id] !== undefined) {
            relink(item, links[id]);
        }
    }
    browser._setLocalStore(local);
    ext = loadContentScripts({
        ...DEFAULT_SETTINGS,
        "settings.hide.watched.default": hideWatched,
        "settings.hide.watched.refresh.rate": SCAN_MS,
        ...settings,
    });
    ext.loadMoreVideos = jest.fn();
    await ext.initSubs();
    await flush();
}

beforeEach(() => jest.useFakeTimers({ doNotFake: ['queueMicrotask'] }));

afterEach(() => {
    ext.stopSubs();
    jest.useRealTimers();
});

describe('reading the card\'s link (criteria 9-11)', () => {
    function video(href) {
        const item = cards[ONE];
        relink(item, href);
        vm.runInContext('globalThis.__item = null', ext);
        ext.__item = item;
        return vm.runInContext('new SubscriptionVideo(__item)', ext);
    }

    beforeEach(() => start());

    test.each([
        ['/watch?list=LL&v=AAAAAAAAAAA', 'AAAAAAAAAAA', false],
        ['/watch?list=PLx&index=3&pp=ygU&t=42s&v=AAAAAAAAAAA', 'AAAAAAAAAAA', false],
        ['https://www.youtube.com/watch?v=AAAAAAAAAAA', 'AAAAAAAAAAA', false],
        ['/shorts/AAAAAAAAAAA?feature=share', 'AAAAAAAAAAA', true],
        ['/watch?v=shortsAAAA1', 'shortsAAAA1', false],
        ['/watch?v=AAAAAAAAAAA&pp=shorts', 'AAAAAAAAAAA', false],
    ])('%s: video %s, Short %s', (href, videoId, isShort) => {
        const vid = video(href);
        expect(vid.videoId).toBe(videoId);
        expect(vid.isShort).toBe(isShort);
        expect(ext.getVideoId(cards[ONE])).toBe(videoId);
    });

    test.each([
        NOT_A_VIDEO,
        '/@TestChannelOne',
        '/watch?v=tooShort',
        '/watch?v=AAAAAAAAAAAA',
        'https://music.youtube.com/watch?v=AAAAAAAAAAA',
        'https://example.org/watch?v=AAAAAAAAAAA',
        'http://[',
    ])('%s: no video, not a Short', href => {
        const vid = video(href);
        expect(vid.videoId).toBeNull();
        expect(vid.isShort).toBe(false);
        expect(vid.isStored).toBe(false);
        expect(vid.isMarkedUnwatched).toBe(false);
    });

    test('an ad counts as a Short and has no video, even when its URL carries something like one', () => {
        const vid = video('https://www.googleadservices.com/pagead/aclk?sa=L&v=AAAAAAAAAAA&adurl=/watch?v=AAAAAAAAAAA');
        expect(vid.videoId).toBeNull();
        expect(vid.isShort).toBe(true);
    });

    test('a mix keeps the video from v, and "Hide watched" never hides it', () => {
        vm.runInContext('watchedVideos["wAAAAAAAAAAA"] = 1000', ext);
        const vid = video('/watch?v=AAAAAAAAAAA&list=RDAAAAAAAAAAA&start_radio=1');
        expect(vid.videoId).toBe('AAAAAAAAAAA');
        expect(vid.isMix).toBe(true);
        expect(vid.isStored).toBeTruthy();
        expect(vid.shouldHide()).toBe(false);
    });
});

describe('a card without a video id (criterion 12)', () => {
    const AUTO_MARK = { "settings.mark.watched.youtube.watched": true };

    test('YouTube showing it watched stores nothing and hides nothing (scan and feed observer)', async () => {
        const html = feedHTML.replace(new RegExp(`(<a href="/watch\\?v=${ONE}"[^>]*>.*?)(</yt-thumbnail-view-model>)`), `$1${PROGRESS_BAR}$2`);
        await expectNoSyncWrite(async () => {
            await start({ ...AUTO_MARK, html, links: { [ONE]: NOT_A_VIDEO } });
            await settle();
        });

        expect(storedKeys()).toEqual([]);
        expect(isHidden(cards[ONE])).toBe(false);
        expectNoButtonOrFade(cards[ONE]);
        // the others get their button
        expect(eye(cards[TWO])).not.toBeNull();
    });

    test('the feed observer alone (before any scan) stores nothing for one that arrives showing as watched', async () => {
        await start({ ...AUTO_MARK });
        const item = cards[ONE].cloneNode(true);
        item.querySelectorAll('.subs-btn-container').forEach(e => e.remove());
        relink(item, NOT_A_VIDEO);
        item.querySelector('yt-thumbnail-view-model').insertAdjacentHTML('beforeend', PROGRESS_BAR);

        cards[ONE].parentNode.appendChild(item);
        // the observer's microtask, no scan interval
        await flush();

        expect(storedKeys()).toEqual([]);
        expect(isHidden(item)).toBe(false);
        expectNoButtonOrFade(item);
    });

    test('wnull or nnull left by an older version doesn\'t make it watched or unwatched', async () => {
        await start({ local: { wnull: 1000, nnull: 1000 }, links: { [ONE]: '/@TestChannelOne' } });
        await settle();

        expect(isHidden(cards[ONE])).toBe(false);
        expectNoButtonOrFade(cards[ONE]);
        expect(ext.getPopupStatus().total).toBe(0);
    });

    test('the other filters still apply to it', async () => {
        await start({ links: { [ONE]: NOT_A_VIDEO }, "settings.hide.title.patterns": "Test Cow Video One" });
        await settle();

        expect(isHidden(cards[ONE])).toBe(true);
        expect(cards[ONE].dataset.ybsHiddenReason).toBe('title-pattern');
        expect(cards[ONE].dataset.ybsHiddenVideo).toBe('');
        expect(storedKeys()).toEqual([]);
    });

    test('"Mark all as watched" with only it to mark writes nothing to sync', async () => {
        await start({ local: { ['w' + TWO]: 1000, ['w' + THREE]: 1000, wtestCow_004: 1000, wtestCowS_01: 1000 },
            links: { [ONE]: NOT_A_VIDEO } });
        await expectNoSyncWrite(() => ext.markAllAsWatched());

        expect(storedKeys()).toEqual(['w' + TWO, 'w' + THREE, 'wtestCow_004', 'wtestCowS_01'].sort());
        expectNoButtonOrFade(cards[ONE]);
    });

    test('"Mark all as watched" leaves it alone and marks the others', async () => {
        await start({ links: { [ONE]: NOT_A_VIDEO } });
        ext.markAllAsWatched();
        await flush();

        // the ad (a googleadservices link) gets nothing either
        expect(storedKeys()).toEqual(['w' + TWO, 'w' + THREE, 'wtestCow_004', 'wtestCowS_01'].sort());
        expect(isHidden(cards[ONE])).toBe(false);
        expectNoButtonOrFade(cards[ONE]);
        expect(isHidden(cards[TWO])).toBe(true);
    });

    test('a click on the eye left from the video it showed before stores nothing and swaps nothing', async () => {
        await start({ hideWatched: false });
        const leftover = eye(cards[ONE]);
        expect(leftover).not.toBeNull();

        relink(cards[ONE], NOT_A_VIDEO);
        await expectNoSyncWrite(async () => {
            leftover.click();
            await flush();
        });

        expect(storedKeys()).toEqual([]);
        expect(crossedEye(cards[ONE])).toBeNull();
        expectNoButtonOrFade(cards[ONE]);
    });

    test('… and on the crossed eye of a watched video it showed before', async () => {
        await start({ hideWatched: false, local: { ['w' + ONE]: 1000 } });
        const leftover = crossedEye(cards[ONE]);
        expect(leftover).not.toBeNull();

        relink(cards[ONE], '/@TestChannelOne');
        await expectNoSyncWrite(async () => {
            leftover.click();
            await flush();
        });

        expect(storedKeys()).toEqual(['w' + ONE]);
        expect(eye(cards[ONE])).toBeNull();
        expectNoButtonOrFade(cards[ONE]);
    });

    test('a hidden card YouTube shows as watched that loses its video is shown, not stored', async () => {
        const html = feedHTML.replace(new RegExp(`(<a href="/watch\\?v=${ONE}"[^>]*>.*?)(</yt-thumbnail-view-model>)`), `$1${PROGRESS_BAR}$2`);
        await start({ ...AUTO_MARK, html });
        expect(isHidden(cards[ONE])).toBe(true);
        expect(storedKeys()).toEqual(['w' + ONE]);

        relink(cards[ONE], NOT_A_VIDEO);
        await expectNoSyncWrite(async () => {
            await settle();
            await settle();
        });

        expect(storedKeys()).toEqual(['w' + ONE]);
        expect(isHidden(cards[ONE])).toBe(false);
        expectNoButtonOrFade(cards[ONE]);
    });
});

describe('recycled cards (criterion 13)', () => {
    test('video → none → another video: button and fade follow, judged again each time', async () => {
        await start({ hideWatched: false, local: { ['w' + ONE]: 1000, ['w' + NEW]: 1000 } });
        const item = cards[ONE];
        expect(crossedEye(item)).not.toBeNull();
        expect(isFaded(item)).toBe(true);

        relink(item, NOT_A_VIDEO);
        nextScan();
        expectNoButtonOrFade(item);

        relink(item, '/watch?v=' + TWO);
        nextScan();
        expect(eye(item)).not.toBeNull();
        expect(buttons(item)).toHaveLength(1);
        expect(buttons(item)[0].dataset.ybsButtonVideo).toBe(TWO);
        expect(isFaded(item)).toBe(false);

        relink(item, '/watch?v=' + NEW);
        nextScan();
        expect(crossedEye(item)).not.toBeNull();
        expect(buttons(item)).toHaveLength(1);
        expect(isFaded(item)).toBe(true);
        expect(storedKeys()).toEqual(['w' + ONE, 'w' + NEW]);
    });

    test('a card hidden as watched that loses its video comes back; with a watched video it hides again', async () => {
        await start({ local: { ['w' + ONE]: 1000, ['w' + NEW]: 1000 } });
        const item = cards[ONE];
        expect(isHidden(item)).toBe(true);

        relink(item, NOT_A_VIDEO);
        await settle();
        expect(isHidden(item)).toBe(false);
        expectNoButtonOrFade(item);

        relink(item, '/watch?v=' + NEW);
        await settle();
        expect(isHidden(item)).toBe(true);
        expect(item.dataset.ybsHiddenVideo).toBe(NEW);
    });

    test('"Mark all as watched" and Undo with a video on two cards, one of them reused for no video before the Undo (guard; Undo\'s own checks are in mark-all-undo.test.js)', async () => {
        await start();
        relink(cards[TWO], '/watch?v=' + ONE);
        ext.markAllAsWatched();
        await flush();
        expect(isHidden(cards[ONE])).toBe(true);
        expect(isHidden(cards[TWO])).toBe(true);

        // YouTube put something else in one of them before the Undo
        relink(cards[TWO], NOT_A_VIDEO);
        document.querySelector('.subs-mark-all-notice button').click();
        await flush();

        expect(stored()['w' + ONE]).toBeUndefined();
        expect(stored()['n' + ONE]).toEqual(expect.any(Number));
        expect(isHidden(cards[ONE])).toBe(false);
        expect(storedKeys().filter(key => !key.includes('testCow'))).toEqual([]);
    });
});
