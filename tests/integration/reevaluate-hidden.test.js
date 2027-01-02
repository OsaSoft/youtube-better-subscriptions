/**
 * A card's hidden state, button and fade follow the video it shows now and the current watch history,
 * not the moment it was first scanned: YouTube reuses cards for other videos without navigating (the
 * home page's chips), renders some metadata late, and the history changes in other tabs. And what the
 * user marked wins over what YouTube shows as watched.
 *
 * The content scripts share one context here, as in the browser, on real storage (common.js).
 *
 * @jest-environment-options {"url": "https://www.youtube.com/feed/subscriptions"}
 */

const fs = require('fs');
const path = require('path');
const { loadContentScripts, readBinding } = require('../helpers/load-source');

const feedHTML = fs.readFileSync(
    path.join(__dirname, '../fixtures/subscription-feed-2026-12-cow.html'),
    'utf8'
);
const SCAN_MS = 3000;
const PROGRESS_BAR = '<yt-thumbnail-overlay-progress-bar-view-model><div class="ytThumbnailOverlayProgressBarHost' +
    'WatchedProgressBarSegment"></div></yt-thumbnail-overlay-progress-bar-view-model>';
const [ONE, TWO, THREE] = ['testCow_001', 'testCow_002', 'testCow_003'];

let ext;

const card = videoId => document.querySelector(`a[href*="${videoId}"]`).closest('ytd-rich-item-renderer');
const isHidden = item => item.style.display === 'none' && item.classList.contains(HIDDEN_CLASS);
const isFaded = item => item.querySelector('.semitransparent') !== null;
const eye = item => item.querySelector('#' + MARK_WATCHED_BTN);
const crossedEye = item => item.querySelector('#' + MARK_UNWATCHED_BTN);
const stored = () => readBinding(ext, 'watchedVideos');
const nextScan = () => jest.advanceTimersByTime(SCAN_MS);
// until nothing the page did so far is still waiting to be judged again
async function settle() {
    for (let i = 0; i < 3; i++) {
        await flush();
        nextScan();
    }
    await flush();
}

// lets observer callbacks and storage promises run, without touching (fake) timers
async function flush() {
    for (let i = 0; i < 20; i++) {
        await Promise.resolve();
    }
}

function expectUnwatched(item) {
    expect(isHidden(item)).toBe(false);
    expect(isFaded(item)).toBe(false);
    expect(eye(item)).not.toBeNull();
    expect(crossedEye(item)).toBeNull();
}

function expectWatchedAndVisible(item) {
    expect(isHidden(item)).toBe(false);
    expect(isFaded(item)).toBe(true);
    expect(eye(item)).toBeNull();
    expect(crossedEye(item)).not.toBeNull();
}

const addProgressBar = item => item.querySelector('yt-thumbnail-view-model').insertAdjacentHTML('beforeend', PROGRESS_BAR);

// YouTube puts another video in the card. childList: with new child elements too, as on home; else
// only its links change
function reuse(item, videoId, { duration = '10:00', childList = true } = {}) {
    item.querySelectorAll('a[href^="/watch"]').forEach(a => a.setAttribute('href', '/watch?v=' + videoId));
    item.querySelector('h3').setAttribute('title', 'Video ' + videoId);
    if (childList) {
        const badge = item.querySelector('badge-shape');
        const fresh = badge.cloneNode(true);
        fresh.querySelector('.ytBadgeShapeText').textContent = duration;
        badge.replaceWith(fresh);
    }
}

// What the writer in the background does to storage.local, announced as browsers do
async function changeLocal({ set = {}, remove = [] }) {
    const store = browser._getLocalStore();
    const changes = {};
    for (const key of remove.filter(key => key in store)) {
        changes[key] = { oldValue: store[key] };
        delete store[key];
    }
    for (const key of Object.keys(set)) {
        changes[key] = { oldValue: store[key], newValue: set[key] };
        store[key] = set[key];
    }
    browser._triggerStorageChange(changes, 'local');
    await flush();
}

// Another tab or device marked the videos
async function changedElsewhere(...operations) {
    const now = Date.now() + 5000;
    await changeLocal({ set: Object.fromEntries(operations.map(op => [op, now])) });
    await changeLocal({ remove: operations.map(ext.getOppositeOperation) });
}

async function start({ local = {}, hideWatched = true, html = feedHTML, url = '/feed/subscriptions', ...settings } = {}) {
    window.history.replaceState({}, '', url);
    document.body.innerHTML = '<div id="end"></div>' + html;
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
    window.history.replaceState({}, '', '/');
});

describe('an explicit "unwatched" wins over YouTube\'s progress bar', () => {
    const AUTO_MARK = { "settings.mark.watched.youtube.watched": true };
    const withProgressBar = feedHTML.replace(new RegExp(`(<a href="/watch\\?v=${ONE}"[^>]*>.*?)(</yt-thumbnail-view-model>)`), `$1${PROGRESS_BAR}$2`);

    test('first contact: a video without a stored state is marked watched', async () => {
        await start({ ...AUTO_MARK, html: withProgressBar, hideWatched: false });

        expect(stored()['w' + ONE]).toEqual(expect.any(Number));
        expectWatchedAndVisible(card(ONE));
        expectUnwatched(card(TWO));
    });

    test('unwatching sticks through the following scans, and the eye marks it watched again', async () => {
        await start({ ...AUTO_MARK, html: withProgressBar, hideWatched: false });

        crossedEye(card(ONE)).click();
        for (let i = 0; i < 3; i++) {
            nextScan();
            await flush();
        }
        expect(stored()['n' + ONE]).toEqual(expect.any(Number));
        expect(stored()['w' + ONE]).toBeUndefined();
        expectUnwatched(card(ONE));

        eye(card(ONE)).click();
        nextScan();
        expect(stored()['w' + ONE]).toEqual(expect.any(Number));
        expectWatchedAndVisible(card(ONE));
    });

    test('a card rendered later (feed observer) stays unwatched too', async () => {
        await start({ ...AUTO_MARK, html: '', local: { ['n' + ONE]: 1000 } });

        document.body.insertAdjacentHTML('beforeend', withProgressBar);
        await flush();

        expect(stored()['w' + ONE]).toBeUndefined();
        expectUnwatched(card(ONE));
    });

    test('the watch page still stores it as watched', async () => {
        await start({ ...AUTO_MARK, local: { ['n' + ONE]: 1000 }, "settings.hide.watched.auto.store": true });
        window.history.replaceState({}, '', '/watch?v=' + ONE);

        ext.onVideoPage();
        // once the saved settings are known (settingsReady)
        await flush();

        expect(stored()['w' + ONE]).toEqual(expect.any(Number));
        expect(stored()['n' + ONE]).toBeUndefined();
    });
});

describe('the watch history changes elsewhere', () => {
    test('a video marked unwatched comes back on every card, with no other change and no loading', async () => {
        await start({ local: { ['w' + ONE]: 1000, ['w' + TWO]: 1000 } });
        const [one, two] = [card(ONE), card(TWO)];
        const copy = one.cloneNode(true);
        document.querySelector('ytd-rich-shelf-renderer #contents').appendChild(copy);
        nextScan();
        expect([one, copy, two, card(THREE)].map(isHidden)).toEqual([true, true, true, false]);
        ext.loadMoreVideos.mockClear();

        await changedElsewhere('n' + ONE);

        expectUnwatched(one);
        expectUnwatched(copy);
        expect(isHidden(two)).toBe(true);
        expect(ext.loadMoreVideos).not.toHaveBeenCalled();
    });

    test('a card another rule hides stays hidden, now counted under that rule', async () => {
        await start({ local: { wtestCowS_01: 1000 }, "settings.hide.shorts": true });
        const short = card('testCowS_01');
        expect(ext.getPopupStatus().counts).toEqual({ watched: 1 });

        await changedElsewhere('ntestCowS_01');

        expect(isHidden(short)).toBe(true);
        expect(ext.getPopupStatus().counts).toEqual({ shorts: 1 });
    });

    test('a shelf hidden because all its cards were comes back with the card', async () => {
        await start({ local: { wtestCowS_01: 1000 } });
        const shelf = card('testCowS_01').closest('ytd-rich-section-renderer');
        expect(shelf.style.display).toBe('none');

        await changedElsewhere('ntestCowS_01');

        expect(shelf.style.display).toBe('');
        expectUnwatched(card('testCowS_01'));
    });

    test('with Hide watched off the card loses its fade at the next scan', async () => {
        await start({ local: { ['w' + ONE]: 1000 }, hideWatched: false });
        expectWatchedAndVisible(card(ONE));

        await changedElsewhere('n' + ONE);
        nextScan();

        expectUnwatched(card(ONE));
    });

    test('a history clear shows the cards', async () => {
        await start({ local: { ['w' + ONE]: 1000 } });
        expect(isHidden(card(ONE))).toBe(true);

        await changeLocal({ remove: ['w' + ONE] });
        await changeLocal({ set: { vw_local_reset: Date.now() } });

        expectUnwatched(card(ONE));
    });

    test('a video marked watched is hidden by the next scan', async () => {
        await start();

        await changedElsewhere('w' + ONE);
        nextScan();

        expect(isHidden(card(ONE))).toBe(true);
    });
});

describe('a missing duration is no evidence of a premiere while the card renders', () => {
    const PREMIERES = { "settings.hide.premieres": true };

    // takes the element out of the card and returns a function that puts it back
    function takeOut(item, selector) {
        const elem = item.querySelector(selector);
        const [parent, next] = [elem.parentNode, elem.nextSibling];
        elem.remove();
        return () => parent.insertBefore(elem, next);
    }

    test('a card whose metadata has not rendered is left visible', async () => {
        await start(PREMIERES);
        takeOut(card(ONE), 'yt-lockup-metadata-view-model');
        takeOut(card(ONE), 'badge-shape');

        nextScan();

        expect(isHidden(card(ONE))).toBe(false);
    });

    test('a card hidden as a premiere comes back within a scan of its duration badge', async () => {
        await start({ ...PREMIERES, html: '' });
        document.body.insertAdjacentHTML('beforeend', feedHTML);
        const putBack = takeOut(card(ONE), 'badge-shape');
        nextScan();
        expect(isHidden(card(ONE))).toBe(true);
        expect(ext.getPopupStatus().counts).toEqual({ premiere: 1 });
        nextScan();
        expect(isHidden(card(ONE))).toBe(true);

        putBack();
        await flush();
        nextScan();

        expectUnwatched(card(ONE));
    });

    test('so does one whose duration is filled into the badge as text', async () => {
        await start({ ...PREMIERES, html: '' });
        document.body.insertAdjacentHTML('beforeend', feedHTML);
        const text = card(ONE).querySelector('.ytBadgeShapeText');
        text.textContent = '';
        await settle();
        expect(isHidden(card(ONE))).toBe(true);

        text.textContent = '10:00';
        await flush();
        nextScan();

        expect(isHidden(card(ONE))).toBe(false);
    });

    test('and one whose duration is written into the text that is already there', async () => {
        await start({ ...PREMIERES, html: '' });
        document.body.insertAdjacentHTML('beforeend', feedHTML);
        const text = card(ONE).querySelector('.ytBadgeShapeText');
        text.firstChild.data = '';
        await settle();
        expect(isHidden(card(ONE))).toBe(true);

        text.firstChild.data = '10:00';
        await flush();
        nextScan();

        expect(isHidden(card(ONE))).toBe(false);
    });

    test('a card hidden for its duration comes back when YouTube takes the badge out', async () => {
        await start({ "settings.hide.duration.longer": true, "settings.hide.duration.longer.minutes": 45 });
        const item = card(ONE); // 50:10
        await settle();
        expect(isHidden(item)).toBe(true);

        item.querySelector('badge-shape').remove();
        await flush();
        nextScan();

        expect(isHidden(item)).toBe(false);
    });

    test('but not when the duration filter hides it', async () => {
        await start({ ...PREMIERES, html: '', "settings.hide.duration.longer": true, "settings.hide.duration.longer.minutes": 45 });
        document.body.insertAdjacentHTML('beforeend', feedHTML);
        const item = card(ONE); // 50:10
        const putBack = takeOut(item, 'badge-shape');
        nextScan();

        putBack();
        await flush();
        nextScan();

        expect(isHidden(item)).toBe(true);
        expect(item.dataset.ybsHiddenReason).toBe('duration-longer');
    });
});

describe('YouTube reuses a card for another video', () => {
    test.each([true, false])('a hidden card shows an unwatched video at once (new child elements: %s)', async (childList) => {
        await start({ local: { ['w' + ONE]: 1000 } });
        const item = card(ONE);
        expect(isHidden(item)).toBe(true);

        reuse(item, 'otherVid_01', { childList });
        await flush();

        expectUnwatched(item);
        expect(ext.getPopupStatus().total).toBe(0);

        // and back
        reuse(item, ONE, { childList });
        await flush();
        expect(isHidden(item)).toBe(true);
        expect(ext.getPopupStatus().counts).toEqual({ watched: 1 });
    });

    test('a hidden card that gets another video a rule hides stays hidden, under that rule', async () => {
        await start({ local: { ['w' + ONE]: 1000 }, "settings.hide.duration.shorter": true, "settings.hide.duration.shorter.minutes": 5 });
        const item = card(ONE);

        reuse(item, 'otherVid_01', { duration: '1:00' });
        await flush();

        expect(isHidden(item)).toBe(true);
        expect(ext.getPopupStatus().counts).toEqual({ 'duration-shorter': 1 });
    });

    test('a hidden card taken out and put back with another video is shown', async () => {
        await start({ local: { ['w' + ONE]: 1000 } });
        const item = card(ONE);
        const parent = item.parentNode;
        item.remove();
        reuse(item, 'otherVid_01');
        parent.appendChild(item);
        await flush();

        expectUnwatched(item);
    });

    test('a hidden card that gets a video only YouTube shows as watched stays hidden, then is stored', async () => {
        await start({ local: { ['w' + ONE]: 1000 }, "settings.mark.watched.youtube.watched": true });
        const item = card(ONE);

        reuse(item, 'otherVid_01');
        addProgressBar(item);
        await flush();
        expect(isHidden(item)).toBe(true);

        // stored once a scan interval went by without YouTube changing the card again
        nextScan();
        expect(isHidden(item)).toBe(true);
        nextScan();
        expect(isHidden(item)).toBe(true);
        expect(stored().wotherVid_01).toEqual(expect.any(Number));
    });

    test('a progress bar that arrives before the links change marks neither video by mistake', async () => {
        await start({ "settings.mark.watched.youtube.watched": true,
            "settings.hide.duration.longer": true, "settings.hide.duration.longer.minutes": 45 });
        const item = card(ONE); // 50:10, hidden for its duration
        await settle();
        jest.advanceTimersByTime(SCAN_MS - 25);

        addProgressBar(item); // the new video's, 25 ms before a scan
        await flush();
        jest.advanceTimersByTime(50);
        reuse(item, 'otherVid_01', { duration: '59:00' }); // its links, 25 ms after
        await flush();
        await settle();

        expect(stored()['w' + ONE]).toBeUndefined();
        expect(stored().wotherVid_01).toEqual(expect.any(Number));
        expect(isHidden(item)).toBe(true);
    });

    test('a visible card reused for a watched-on-YouTube video another rule hides is stored too', async () => {
        await start({ "settings.mark.watched.youtube.watched": true,
            "settings.hide.duration.longer": true, "settings.hide.duration.longer.minutes": 45 });
        const item = card(TWO); // 12:05, visible
        await settle();
        expect(isHidden(item)).toBe(false);

        reuse(item, 'otherVid_01', { duration: '59:00' });
        addProgressBar(item);
        await settle();

        expect(isHidden(item)).toBe(true);
        expect(stored().wotherVid_01).toEqual(expect.any(Number));
    });

    test('a history change elsewhere does not flash a hidden card that just got a watched-on-YouTube video', async () => {
        await start({ local: { ['w' + ONE]: 1000, ['w' + TWO]: 1000 }, "settings.mark.watched.youtube.watched": true });
        const item = card(ONE);
        await settle();

        reuse(item, 'otherVid_01');
        addProgressBar(item);
        await flush();
        await changedElsewhere('n' + TWO, 'w' + ONE);

        expect(isHidden(item)).toBe(true);
        expectUnwatched(card(TWO));
        await settle();
        expect(isHidden(item)).toBe(true);
        expect(stored().wotherVid_01).toEqual(expect.any(Number));
    });

    test('a hidden card that gets a watched-on-YouTube video another rule hides is stored too', async () => {
        await start({ local: { ['w' + ONE]: 1000 }, "settings.mark.watched.youtube.watched": true,
            "settings.hide.duration.longer": true, "settings.hide.duration.longer.minutes": 45 });
        const item = card(ONE);

        reuse(item, 'otherVid_01', { duration: '59:00' });
        addProgressBar(item);
        await flush();
        nextScan();
        nextScan();

        expect(isHidden(item)).toBe(true);
        expect(stored().wotherVid_01).toEqual(expect.any(Number));
        expect(item.dataset.ybsHiddenReason).toBe('watched');
    });

    test('a hidden card judged between two steps of the change is judged again by the next scan', async () => {
        await start({ local: { ['w' + TWO]: 1000 }, "settings.hide.title.patterns": "Cow Video One" });
        const item = card(ONE);
        await settle();
        expect(item.dataset.ybsHiddenReason).toBe('title-pattern');

        // the links first; a scan falls in before the title follows
        item.querySelectorAll('a[href^="/watch"]').forEach(a => a.setAttribute('href', '/watch?v=otherVid_01'));
        await flush();
        nextScan();
        expect(isHidden(item)).toBe(true);
        item.querySelector('h3').setAttribute('title', 'Another video');
        await flush();
        nextScan();

        expectUnwatched(item);
    });

    test.each([false, true])("the progress bar of the video a card showed before doesn't mark the new one watched (buttons hidden: %s)", async (noButtons) => {
        await start({ local: { ['w' + ONE]: 1000 }, hideWatched: false, "settings.mark.watched.youtube.watched": true,
            "settings.hide.mark.watched.button": noButtons });
        const item = card(ONE);
        addProgressBar(item);
        await settle();

        // YouTube changes the links first and takes the old progress bar out a moment later
        reuse(item, 'otherVid_01', { childList: false });
        await flush();
        expect(stored().wotherVid_01).toBeUndefined();
        jest.advanceTimersByTime(50);
        reuse(item, 'otherVid_01');
        await flush();
        expect(stored().wotherVid_01).toBeUndefined();
        item.querySelector('yt-thumbnail-overlay-progress-bar-view-model').remove();
        await settle();

        expect(stored().wotherVid_01).toBeUndefined();
        expect(isHidden(item)).toBe(false);
        if (!noButtons) {
            expectUnwatched(item);
        }
    });

    test('a hidden card reused for a video with a progress bar stays hidden when a scan falls right after the change', async () => {
        await start({ local: { ['w' + ONE]: 1000 }, "settings.mark.watched.youtube.watched": true });
        const item = card(ONE);
        await settle();
        jest.advanceTimersByTime(SCAN_MS - 500);

        reuse(item, 'otherVid_01');
        addProgressBar(item);
        await flush();
        jest.advanceTimersByTime(500); // the scan, half a second after the change
        await flush();
        expect(isHidden(item)).toBe(true);
        expect(stored().wotherVid_01).toBeUndefined();

        nextScan();
        expect(isHidden(item)).toBe(true);
        expect(stored().wotherVid_01).toEqual(expect.any(Number));
    });

    test('a reused card whose new video does have a progress bar is marked once the change has settled', async () => {
        await start({ hideWatched: false, "settings.mark.watched.youtube.watched": true });
        const item = card(ONE);
        await settle();

        reuse(item, 'otherVid_01');
        addProgressBar(item);
        await settle();

        expect(stored().wotherVid_01).toEqual(expect.any(Number));
        expectWatchedAndVisible(item);
    });

    test('a shelf left hidden as empty is not measured again on every scan', async () => {
        await start({ local: { wtestCowS_01: 1000 } });
        const shelf = card('testCowS_01').closest('ytd-rich-section-renderer');
        await settle();
        expect(shelf.style.display).toBe('none');
        ext.isRendered = jest.fn(ext.isRendered);

        nextScan();
        nextScan();

        expect(ext.isRendered.mock.calls.filter(([element]) => shelf.contains(element) && element !== shelf)).toEqual([]);
        expect(shelf.style.display).toBe('none');
    });

    test('a shelf hidden as empty is shown once YouTube puts new cards in it', async () => {
        await start({ local: { wtestCowS_01: 1000 } });
        const short = card('testCowS_01');
        const shelf = short.closest('ytd-rich-section-renderer');
        const fresh = card(THREE).cloneNode(true);
        fresh.querySelectorAll('.subs-btn-container').forEach(e => e.remove());
        nextScan();
        expect(shelf.style.display).toBe('none');

        short.replaceWith(fresh);
        nextScan();

        expect(shelf.style.display).toBe('');
    });

    describe('the button belongs to the video shown now', () => {
        test.each([true, false])('unwatched to unwatched, clicked before anything is scanned (Hide watched: %s)', async (hideWatched) => {
            await start({ hideWatched });
            const item = card(ONE);
            const button = eye(item);

            reuse(item, 'otherVid_01', { childList: false });
            button.click();

            expect(stored().wotherVid_01).toEqual(expect.any(Number));
            expect(stored()['w' + ONE]).toBeUndefined();
            if (hideWatched) {
                expect(isHidden(item)).toBe(true);
            } else {
                expectWatchedAndVisible(item);
            }
        });

        test('the crossed eye unwatches the video shown now', async () => {
            await start({ hideWatched: false, local: { ['w' + ONE]: 1000, wotherVid_01: 1000 } });
            const item = card(ONE);

            reuse(item, 'otherVid_01', { childList: false });
            crossedEye(item).click();

            expect(stored().notherVid_01).toEqual(expect.any(Number));
            expect(stored()['w' + ONE]).toBe(1000);
            expectUnwatched(item);
        });

        test('it is rebuilt for the new video as YouTube changes the card, once', async () => {
            await start({ hideWatched: false, local: { ['w' + ONE]: 1000 } });
            const [one, two] = [card(ONE), card(TWO)];
            const old = eye(two);

            reuse(one, 'otherVid_01');
            reuse(two, 'otherVid_02', { childList: false });
            await flush();

            expectUnwatched(one);
            expectUnwatched(two);
            const rebuilt = eye(two);
            expect(rebuilt).not.toBe(old);
            nextScan();
            expect(eye(two)).toBe(rebuilt);
            expect(two.querySelectorAll('.subs-btn-container')).toHaveLength(1);
        });
    });
});

describe('collab uploader', () => {
    test('one read for another video cannot hide the card', async () => {
        await start({ "settings.hide.collabs.unsubscribed": true });
        ext.isSubscribedToChannel = channelId => channelId === null || channelId === 'UCsubscribed';
        const item = card(ONE);
        item.querySelector('h3').appendChild(document.createElement('yt-avatar-stack-view-model'));
        item.dataset.posterChannelId = 'UCother';
        item.dataset.posterChannelVideo = 'otherVid_01';
        nextScan();
        expect(isHidden(item)).toBe(false);

        item.dataset.posterChannelVideo = ONE;
        nextScan();
        expect(isHidden(item)).toBe(true);
    });
});

describe('hidden cards YouTube removed', () => {
    test('are neither kept nor counted, and count again once put back', async () => {
        await start({ local: { ['w' + ONE]: 1000, ['w' + TWO]: 1000 } });
        const item = card(ONE);
        const parent = item.parentNode;

        item.remove();
        expect(ext.getPopupStatus().total).toBe(1);
        expect(() => readBinding(ext, 'hidden')).toThrow(); // no list of them that would keep them alive

        parent.appendChild(item);
        expect(ext.getPopupStatus().total).toBe(2);
        ext.hideWatchedChanged();
        expect(isHidden(item)).toBe(false);
    });
});

test('the scan judges hidden cards again only after YouTube changed them', async () => {
    await start({ local: { ['w' + ONE]: 1000, ['w' + TWO]: 1000 } });
    ext.rejudgeCard = jest.fn(ext.rejudgeCard);
    // building the buttons of hidden cards (and the compact layout's wrapper) doesn't count as a change
    await settle();
    expect(ext.rejudgeCard).not.toHaveBeenCalled();

    nextScan();
    expect(ext.rejudgeCard).not.toHaveBeenCalled();

    card(ONE).querySelector('h3').appendChild(document.createElement('span'));
    await flush();
    expect(ext.rejudgeCard).not.toHaveBeenCalled();
    // by the next scan, and once more by the one after it in case YouTube wasn't done with the card
    nextScan();
    nextScan();
    nextScan();
    nextScan();
    expect(ext.rejudgeCard).toHaveBeenCalledTimes(2);
});
