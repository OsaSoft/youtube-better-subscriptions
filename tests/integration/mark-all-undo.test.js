/**
 * Undo for "Mark all as watched" (#306).
 *
 * Mark all shows a notice "Marked N videos as watched · Undo" for about 10 s. Undo writes the
 * opposite operation for exactly that batch: videos unwatched before go back to unwatched and their
 * cards come back; videos already watched stay watched. The batch is recorded with one write of
 * storage.local, the undo with another. Storage is the real common.js; syncing is the background's.
 */

const fs = require('fs');
const path = require('path');
const { loadUtil, loadCommon, loadQueries, loadSubscriptionsVideo, loadSubsUI, loadSubs } = require('../helpers/load-source');

const camelHTML = fs.readFileSync(
    path.join(__dirname, '../fixtures/subscription-feed-2026-11-camel.html'),
    'utf8'
);

const NOTICE = '#osasoft-better-subscriptions_mark-all-notice';
const UNDO = '#osasoft-better-subscriptions_mark-all-undo';
const IDS = ['testCam_001', 'testCam_002', 'testCam_003'];

describe('"Mark all as watched" undo (#306)', () => {
    let watched;
    let uiCtx;
    let subsCtx;

    // prior: {videoId: 'w' | 'n'} stored before the page loads
    function setup({ hideWatched = true, prior = {} } = {}) {
        document.body.innerHTML = '<div id="page"><div id="end"></div></div>';
        settings["settings.mark.watched.button.compact"] = false;
        settings["settings.hide.mark.watched.button"] = false;
        settings["settings.hide.watched.all.label"] = true;

        loadUtil();
        loadCommon();
        watched = global.watchedVideos;
        for (const [videoId, op] of Object.entries(prior)) {
            watched[op + videoId] = 1000;
        }
        global.processSections = jest.fn();

        loadQueries();
        global.hidden = [];
        global.hideWatched = hideWatched;
        global.hidePremieres = false;
        global.hideShorts = false;
        global.hideLives = false;
        global.hideMembersOnly = false;
        global.hideCollabsUnsubscribed = false;
        const videoCtx = loadSubscriptionsVideo();
        global.SubscriptionVideo = function (elem) {
            return global.createSubscriptionVideo(elem);
        };
        global.isYouTubeWatched = () => false;
        global.loadMoreVideos = jest.fn();
        uiCtx = loadSubsUI();
        videoCtx.buildMarkWatchedButton = uiCtx.buildMarkWatchedButton;
        subsCtx = loadSubs();
        uiCtx.markAllAsWatched = subsCtx.markAllAsWatched;

        document.getElementById('page').insertAdjacentHTML('beforeend', camelHTML);
        // the first scan: buttons, and stored watched videos hidden
        uiCtx.removeWatchedAndAddButton();
        brwsr.storage.local.set.mockClear();
    }

    // the operations of each write that recorded any
    const recordings = async () => {
        for (let i = 0; i < 20; i++) {
            await Promise.resolve();
        }
        return brwsr.storage.local.set.mock.calls.map(([items]) => Object.keys(items).filter(key => /^[wn]test/.test(key)).sort());
    };
    const card = videoId => document.querySelector(`a[href*="${videoId}"]`).closest('ytd-rich-item-renderer');
    const isHidden = item => item.style.display === 'none' || item.classList.contains(HIDDEN_CLASS);
    const isFaded = item => item.querySelector('.semitransparent') !== null || item.classList.contains('semitransparent');
    const notices = () => document.querySelectorAll(NOTICE);
    const undo = () => document.querySelector(UNDO).click();
    // the text goes into the live region just after the notice is added
    // what's on screen; the status line (for screen readers) gets the same text just after
    const noticeText = () => {
        const text = document.querySelector(NOTICE + ' .subs-mark-all-notice__text').textContent;
        jest.advanceTimersByTime(50);
        expect(document.querySelector(NOTICE + ' [role="status"]').textContent).toBe(text);
        return text;
    };

    beforeEach(() => jest.useFakeTimers({ doNotFake: ['queueMicrotask'] }));
    afterEach(() => {
        global.closeMarkAllNotice && global.closeMarkAllNotice();
        jest.useRealTimers();
    });

    test('undo restores each video\'s previous state: unwatched and unknown come back, watched stays', async () => {
        setup({ hideWatched: true, prior: { testCam_002: 'w', testCam_003: 'n' } });
        expect(IDS.map(id => isHidden(card(id)))).toEqual([false, true, false]);

        subsCtx.markAllAsWatched();

        expect(IDS.map(id => isHidden(card(id)))).toEqual([true, true, true]);
        expect(noticeText()).toContain('Marked 2 videos as watched');
        await recordings();

        jest.advanceTimersByTime(3000);
        undo();

        expect(watched.wtestCam_001).toBeUndefined();
        expect(watched.ntestCam_001).toEqual(expect.any(Number));
        expect(watched.wtestCam_002).toBe(1000);
        expect(watched.ntestCam_003).toEqual(expect.any(Number));
        expect(watched.wtestCam_003).toBeUndefined();
        // both stored: the later one, "unwatched", is the one that counts
        expect(await recordings()).toEqual([['wtestCam_001', 'wtestCam_003'], ['ntestCam_001', 'ntestCam_003']]);
        expect(brwsr._getLocalStore().ntestCam_001).toBeGreaterThanOrEqual(brwsr._getLocalStore().wtestCam_001 + 1000);

        // back in place, not faded, with the eye; the already-watched one stays hidden
        for (const id of ['testCam_001', 'testCam_003']) {
            const item = card(id);
            expect(isHidden(item)).toBe(false);
            expect(isFaded(item)).toBe(false);
            expect(item.querySelectorAll('#' + MARK_WATCHED_BTN)).toHaveLength(1);
            expect(item.querySelector('#' + MARK_UNWATCHED_BTN)).toBeNull();
        }
        expect(isHidden(card('testCam_002'))).toBe(true);
        expect(notices()).toHaveLength(0);
    });

    test('with "Hide watched" off, an already-watched card stays faded with its WATCHED button after undo', () => {
        setup({ hideWatched: false, prior: { testCam_002: 'w' } });

        subsCtx.markAllAsWatched();
        expect(IDS.map(id => isFaded(card(id)))).toEqual([true, true, true]);
        expect(noticeText()).toContain('Marked 2 videos as watched');
        undo();

        expect(IDS.map(id => isFaded(card(id)))).toEqual([false, true, false]);
        expect(card('testCam_002').querySelector('#' + MARK_UNWATCHED_BTN)).not.toBeNull();
        expect(card('testCam_001').querySelector('#' + MARK_WATCHED_BTN)).not.toBeNull();
    });

    test('a shelf the scan hid once all its videos were marked comes back with them', () => {
        setup();
        subsCtx.markAllAsWatched();
        // as removeWatchedAndAddButton() hides an emptied Shorts shelf
        const item = card('testCam_001');
        const shelf = document.createElement('ytd-rich-section-renderer');
        item.before(shelf);
        shelf.appendChild(item);
        shelf.style.display = 'none';
        shelf.classList.add(PREFIX + 'empty-shelf-hidden');

        undo();

        expect(shelf.style.display).toBe('');
        expect(shelf.classList.contains(PREFIX + 'empty-shelf-hidden')).toBe(false);
        expect(isHidden(item)).toBe(false);
    });

    test('the batch is recorded with one write and the undo with one, not one per video', async () => {
        setup();

        subsCtx.markAllAsWatched();
        expect(await recordings()).toEqual([IDS.map(id => 'w' + id)]);

        undo();
        expect(await recordings()).toEqual([IDS.map(id => 'w' + id), IDS.map(id => 'n' + id)]);
    });

    test('the undo is stamped at least a second after the batch, so other devices don\'t keep "watched" on a tie', () => {
        setup();

        subsCtx.markAllAsWatched();
        const markedAt = watched.wtestCam_001;
        undo();

        expect(watched.ntestCam_001).toBeGreaterThanOrEqual(markedAt + 1000);
    });

    test('Mark all works again after an undo, and can be undone again', () => {
        setup({ prior: { testCam_002: 'w' } });

        subsCtx.markAllAsWatched();
        undo();
        subsCtx.markAllAsWatched();

        expect(watched.wtestCam_001).toEqual(expect.any(Number));
        expect(watched.wtestCam_003).toEqual(expect.any(Number));
        expect(watched.ntestCam_001).toBeUndefined();
        expect(IDS.map(id => isHidden(card(id)))).toEqual([true, true, true]);
        expect(notices()).toHaveLength(1);
        expect(noticeText()).toContain('Marked 2 videos as watched');

        undo();
        expect(IDS.map(id => isHidden(card(id)))).toEqual([false, true, false]);
        expect(watched.ntestCam_003).toEqual(expect.any(Number));
    });

    test('the notice closes itself after 10 s and the videos stay watched', () => {
        setup();

        subsCtx.markAllAsWatched();
        jest.advanceTimersByTime(9999);
        expect(notices()).toHaveLength(1);
        jest.advanceTimersByTime(1);
        expect(notices()).toHaveLength(0);

        expect(IDS.every(id => watched['w' + id])).toBe(true);
    });

    test('the notice stays while hovered and closes 10 s after the pointer leaves', () => {
        setup();

        subsCtx.markAllAsWatched();
        const notice = document.querySelector(NOTICE);
        notice.dispatchEvent(new MouseEvent('mouseenter'));
        jest.advanceTimersByTime(30000);
        expect(notices()).toHaveLength(1);

        notice.dispatchEvent(new MouseEvent('mouseleave'));
        jest.advanceTimersByTime(10000);
        expect(notices()).toHaveLength(0);
    });

    test('a new Mark all replaces the notice, and its timer starts again', () => {
        setup();

        subsCtx.markAllAsWatched();
        jest.advanceTimersByTime(8000);
        // a card YouTube loaded meanwhile
        const more = card('testCam_001').cloneNode(true);
        more.querySelectorAll('.subs-btn-container').forEach(e => e.remove());
        more.querySelectorAll('.semitransparent').forEach(e => e.classList.remove('semitransparent'));
        more.style.display = '';
        more.classList.remove(HIDDEN_CLASS);
        more.querySelectorAll('a[href*="testCam_001"]').forEach(a => a.setAttribute('href', '/watch?v=testCam_004'));
        card('testCam_003').after(more);
        subsCtx.markAllAsWatched();

        expect(notices()).toHaveLength(1);
        expect(noticeText()).toContain('Marked 1 video as watched');
        jest.advanceTimersByTime(8000);
        expect(notices()).toHaveLength(1);
        // only the latest batch can be undone
        undo();
        expect(watched.ntestCam_004).toEqual(expect.any(Number));
        expect(watched.wtestCam_001).toEqual(expect.any(Number));
    });

    test('a second Mark all that finds nothing new (double click) keeps the Undo and restarts the timer', () => {
        setup();

        subsCtx.markAllAsWatched();
        jest.advanceTimersByTime(8000);
        subsCtx.markAllAsWatched();

        expect(notices()).toHaveLength(1);
        expect(noticeText()).toContain('Marked 3 videos as watched');
        jest.advanceTimersByTime(8000);
        expect(notices()).toHaveLength(1);
        undo();
        expect(IDS.every(id => watched['n' + id])).toBe(true);
    });

    test('with nothing to mark the notice says so, without Undo', async () => {
        setup({ prior: { testCam_001: 'w', testCam_002: 'w', testCam_003: 'w' }, hideWatched: false });

        subsCtx.markAllAsWatched();

        expect(noticeText()).toContain('No unwatched videos to mark');
        expect(document.querySelector(UNDO)).toBeNull();
        expect(await recordings()).toEqual([]);
    });

    test('a held-down Enter (key repeat) runs Mark all once', async () => {
        setup();
        uiCtx.addHideAllMenuButton();
        const markAll = document.getElementById(MARK_ALL_WATCHED_BTN);

        markAll.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        markAll.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true }));

        expect(await recordings()).toEqual([IDS.map(id => 'w' + id)]);
        expect(noticeText()).toContain('Marked 3 videos as watched');
    });

    test('undo brings back every card of a video that is on the feed twice', () => {
        setup();
        const copy = card('testCam_002').cloneNode(true);
        card('testCam_003').after(copy);

        subsCtx.markAllAsWatched();
        expect(isHidden(copy)).toBe(true);
        expect(noticeText()).toContain('Marked 3 videos as watched');
        undo();

        expect(document.querySelectorAll('a[href*="testCam_002"]').length).toBeGreaterThan(1);
        for (const item of document.querySelectorAll('ytd-rich-item-renderer')) {
            expect(isHidden(item)).toBe(false);
            expect(isFaded(item)).toBe(false);
        }
    });

    test('undo still unmarks a video whose card YouTube reused; the card follows the video it shows now', () => {
        setup();

        subsCtx.markAllAsWatched();
        const item = card('testCam_001');
        item.querySelectorAll('a[href*="testCam_001"]').forEach(a => a.setAttribute('href', '/watch?v=otherVid_01'));
        undo();

        expect(watched.ntestCam_001).toEqual(expect.any(Number));
        // the other video is neither marked unwatched nor watched: its card is shown, as for any
        // hidden card that no longer shows a watched video
        expect(watched.notherVid_01).toBeUndefined();
        expect(watched.wotherVid_01).toBeUndefined();
        expect(isHidden(item)).toBe(false);
    });

    test('undo also shows a card of the video that loaded after the batch', () => {
        setup();

        subsCtx.markAllAsWatched();
        const original = card('testCam_001');
        const later = original.cloneNode(true);
        original.parentNode.appendChild(later);
        expect(isHidden(later)).toBe(true);
        undo();

        expect(isHidden(original)).toBe(false);
        expect(isHidden(later)).toBe(false);
        expect(isFaded(later)).toBe(false);
    });

    test('one video: singular text', () => {
        setup({ prior: { testCam_001: 'w', testCam_002: 'w' } });

        subsCtx.markAllAsWatched();

        expect(noticeText()).toContain('Marked 1 video as watched');
    });

    test('undo leaves a video whose state changed since (here or on another device)', () => {
        setup();

        subsCtx.markAllAsWatched();
        // another device marked it unwatched and watched again: a newer operation
        global.saveVideoOperation('ntestCam_001', Date.now() + 5000);
        global.saveVideoOperation('wtestCam_001', Date.now() + 6000);
        const newer = watched.wtestCam_001;
        undo();

        expect(watched.wtestCam_001).toBe(newer);
        expect(watched.ntestCam_003).toEqual(expect.any(Number));
    });

    test('keyboard: Enter on Mark all moves focus to Undo, Escape closes the notice and returns focus', () => {
        setup();
        uiCtx.addHideAllMenuButton();
        const markAll = document.getElementById(MARK_ALL_WATCHED_BTN);
        expect(markAll.getAttribute('tabindex')).toBe('0');
        expect(markAll.getAttribute('role')).toBe('button');

        markAll.focus();
        markAll.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

        const undoButton = document.querySelector(UNDO);
        expect(undoButton.tagName).toBe('BUTTON');
        expect(document.activeElement).toBe(undoButton);
        // focused: it doesn't close itself
        jest.advanceTimersByTime(30000);
        expect(notices()).toHaveLength(1);

        undoButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(notices()).toHaveLength(0);
        expect(document.activeElement).toBe(markAll);
        // closed without undo: still watched
        expect(IDS.every(id => watched['w' + id])).toBe(true);
    });

    test('a mouse click on Mark all doesn\'t take the focus', () => {
        setup();
        uiCtx.addHideAllMenuButton();

        document.getElementById(MARK_ALL_WATCHED_BTN).dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true }));

        expect(notices()).toHaveLength(1);
        expect(document.activeElement).not.toBe(document.querySelector(UNDO));
    });

    test('the notice sits under the Mark all button, pointing at it, inside the window, and follows it', () => {
        setup();
        uiCtx.addHideAllMenuButton();
        const markAll = document.getElementById(MARK_ALL_WATCHED_BTN);
        let rect = { left: 400, right: 540, top: 16, bottom: 40, width: 140, height: 24 };
        markAll.getBoundingClientRect = () => rect;

        subsCtx.markAllAsWatched();
        const notice = document.querySelector(NOTICE);
        Object.defineProperty(notice, 'offsetWidth', { configurable: true, value: 300 });
        // placed once more for its width (jsdom lays nothing out, so stub it)
        window.dispatchEvent(new Event('resize'));
        jest.advanceTimersByTime(20);

        expect(notice.classList.contains('subs-mark-all-notice--anchored')).toBe(true);
        expect(notice.style.top).toBe('52px');
        // centred on the button (center 470, width 300), caret at the button's center
        expect(notice.style.left).toBe('320px');
        expect(notice.style.getPropertyValue('--subs-notice-caret')).toBe('150px');

        // near the window's right edge (jsdom: 1024 wide): pushed in, caret still on the button
        rect = { left: 900, right: 1000, top: 16, bottom: 40, width: 100, height: 24 };
        window.dispatchEvent(new Event('resize'));
        jest.advanceTimersByTime(20);
        expect(notice.style.left).toBe('708px');
        expect(notice.style.getPropertyValue('--subs-notice-caret')).toBe('242px');

        // at the very edge the caret stays on the notice
        rect = { left: 1014, right: 1024, top: 16, bottom: 40, width: 10, height: 24 };
        window.dispatchEvent(new Event('resize'));
        jest.advanceTimersByTime(20);
        expect(notice.style.getPropertyValue('--subs-notice-caret')).toBe('284px');

        // scrolled out of the window (a layout where the button isn't in the fixed top bar): toast
        rect = { left: 400, right: 540, top: -60, bottom: -36, width: 140, height: 24 };
        window.dispatchEvent(new Event('scroll'));
        jest.advanceTimersByTime(20);
        expect(notice.classList.contains('subs-mark-all-notice--anchored')).toBe(false);
        expect(notice.style.top).toBe('');
    });

    test('closing the notice removes its window and document listeners', () => {
        setup();
        const removedWindow = jest.spyOn(window, 'removeEventListener');
        const removedDocument = jest.spyOn(document, 'removeEventListener');

        subsCtx.markAllAsWatched();
        document.querySelector(NOTICE + ' .subs-mark-all-notice__close').click();

        const names = [...removedWindow.mock.calls, ...removedDocument.mock.calls].map(call => call[0]);
        expect(names).toEqual(expect.arrayContaining(['resize', 'scroll', 'pointerdown']));
        removedWindow.mockRestore();
        removedDocument.mockRestore();
    });

    test('without the Mark all button on the page the notice is a toast at the bottom left', () => {
        setup();

        subsCtx.markAllAsWatched();

        const notice = document.querySelector(NOTICE);
        expect(notice.classList.contains('subs-mark-all-notice--anchored')).toBe(false);
        expect(notice.style.top).toBe('');
    });

    test('the × button closes the notice without undoing', () => {
        setup();

        subsCtx.markAllAsWatched();
        document.querySelector(NOTICE + ' .subs-mark-all-notice__close').click();

        expect(notices()).toHaveLength(0);
        expect(IDS.every(id => watched['w' + id])).toBe(true);
    });

    test('a click elsewhere in the top bar (opening a menu) closes the notice; the extension\'s controls, the notice and the feed don\'t', () => {
        setup();
        document.body.insertAdjacentHTML('afterbegin', '<div id="masthead-container"><button id="avatar">Y</button></div>');
        const end = document.getElementById('end');
        document.getElementById('masthead-container').appendChild(end);
        uiCtx.addHideAllMenuButton();

        subsCtx.markAllAsWatched();
        document.getElementById(MARK_ALL_WATCHED_BTN).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        card('testCam_001').dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        expect(notices()).toHaveLength(1);

        // the extension's own controls in the top bar: switching Hide watched off to look keeps the Undo
        uiCtx.addHideWatchedCheckbox();
        document.getElementById(HIDE_WATCHED_TOGGLE).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        document.querySelector(UNDO).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        expect(notices()).toHaveLength(1);

        document.getElementById('avatar').dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        expect(notices()).toHaveLength(0);
    });

    test('leaving the page closes the notice', () => {
        setup();

        subsCtx.markAllAsWatched();
        subsCtx.stopSubs();

        expect(notices()).toHaveLength(0);
    });
});
