/**
 * Class-less feed cards (#314): YouTube's web_enable_cow_rich_item_renderer experiment renders
 * <ytd-rich-item-renderer class="ytdRichItemRendererHost …"> without the Polymer style-scope classes
 * and without the #content div: the video lockup, the Short or the ad slot is the card's direct child.
 * The extension must recognise these cards (buttons, hiding, dimming) on the subscriptions feed, home
 * and channel pages, as it does the old ones. Fixtures are trimmed captures of the live pages.
 */

const fs = require('fs');
const path = require('path');
const { loadUtil, loadCommon, loadQueries, loadSubscriptionsVideo, loadSubsUI, loadSubs, loadLayoutCheck } = require('../helpers/load-source');

const feedHTML = fs.readFileSync(
    path.join(__dirname, '../fixtures/subscription-feed-2026-12-cow.html'),
    'utf8'
);
const channelHTML = fs.readFileSync(
    path.join(__dirname, '../fixtures/channel-videos-2026-12-cow.html'),
    'utf8'
);

const GRID_IDS = ['testCow_001', 'testCow_002', 'testCow_003'];

const card = videoId => document.querySelector(`a[href*="${videoId}"]`).closest('ytd-rich-item-renderer');
const adCard = () => document.querySelector('ytd-ad-slot-renderer').closest('ytd-rich-item-renderer');
const isHidden = item => item.style.display === 'none' && item.classList.contains(HIDDEN_CLASS);
const lockupOf = item => item.querySelector(':scope > yt-lockup-view-model');

// lets the MutationObserver callback run, without touching (fake) timers
const flushObserver = async () => {
    await Promise.resolve();
    await Promise.resolve();
};

let videoCtx;
let uiCtx;
let subsCtx;

// Real storage (common.js), buttons (subs-ui.js) and scan (subs.js); only the sync write is a mock.
// watched: video ids stored as watched before the page loads
function setup({ hideWatched = true, hideShorts = false, watched = [], compact = false, html = feedHTML } = {}) {
    document.body.innerHTML = '<div id="page"></div>';
    settings["settings.mark.watched.button.compact"] = compact;
    settings["settings.hide.mark.watched.button"] = false;
    settings["settings.hide.watched.default"] = hideWatched;
    settings["settings.hide.watched.refresh.rate"] = 3000;

    loadUtil();
    loadCommon();
    for (const videoId of watched) {
        global.saveVideoOperation('w' + videoId, 1000);
    }
    global.syncWatchedVideos = jest.fn();
    global.processSections = jest.fn();

    loadQueries();
    global.hidden = [];
    global.hideWatched = hideWatched;
    global.hidePremieres = false;
    global.hideShorts = hideShorts;
    global.hideLives = false;
    global.hideMembersOnly = false;
    global.hideCollabsUnsubscribed = false;
    videoCtx = loadSubscriptionsVideo();
    global.SubscriptionVideo = function (elem) {
        return global.createSubscriptionVideo(elem);
    };
    global.isYouTubeWatched = () => false;
    global.loadMoreVideos = jest.fn();
    uiCtx = loadSubsUI();
    videoCtx.buildMarkWatchedButton = uiCtx.buildMarkWatchedButton;
    subsCtx = loadSubs();

    if (html) {
        document.getElementById('page').insertAdjacentHTML('beforeend', html);
    }
}

describe('class-less feed cards (#314)', () => {
    beforeEach(() => jest.useFakeTimers({ doNotFake: ['queueMicrotask'] }));
    afterEach(() => {
        global.stopSubs && global.stopSubs();
        jest.useRealTimers();
    });

    describe('recognising the cards', () => {
        beforeEach(() => setup());

        test('vidQuery() finds the grid videos, the shelf video and the Short, not the ad', () => {
            const items = [...document.querySelectorAll(vidQuery())];
            expect(items).toHaveLength(5);
            expect(adCard().matches(vidQuery())).toBe(false);
            for (const item of items) {
                expect(item.tagName).toBe('YTD-RICH-ITEM-RENDERER');
                expect(item.classList.contains('style-scope')).toBe(false);
            }
        });

        test('a card the extension hid is left out', () => {
            card('testCow_001').classList.add(HIDDEN_CLASS);
            expect(document.querySelectorAll(vidQuery())).toHaveLength(4);
        });

        test('a post (no lockup, Short or ad slot as its child) is not a video card', () => {
            document.querySelector('ytd-rich-shelf-renderer #contents').insertAdjacentHTML('beforeend',
                '<ytd-rich-item-renderer class="ytdRichItemRendererHost ytdRichItemRendererIsShelfItem">'
                + '<ytd-post-renderer><a href="/post/UgkxTest">post</a></ytd-post-renderer></ytd-rich-item-renderer>');
            const post = document.querySelector('ytd-post-renderer').parentElement;
            expect(post.matches(vidQuery())).toBe(false);
        });

        test('video id, title, duration and channel are read from a grid card', () => {
            const vid = createSubscriptionVideo(card('testCow_002'));
            expect(vid.videoId).toBe('testCow_002');
            expect(videoCtx.getVideoTitle(vid.containingDiv)).toBe('Test Cow Video Two');
            expect(vid.videoDuration).toBe('12:05');
            expect(vid.isShort).toBe(false);
            expect(vid.isPremiere).toBeUndefined();
            expect(vid.isMembersOnly).toBe(false);
            expect(videoCtx.getVideoChannel(vid)).toEqual({ id: null, handle: 'testchanneltwo' });
        });

        test('a Short is read as a Short', () => {
            const vid = createSubscriptionVideo(card('testCowS_01'));
            expect(vid.videoId).toBe('testCowS_01');
            expect(videoCtx.getVideoTitle(vid.containingDiv)).toBe('Test Cow Short');
            expect(vid.isShort).toBe(true);
        });

        test('the lockup is the card\'s content: the button goes after its host, the whole lockup fades', () => {
            const item = card('testCow_001');
            const vid = createSubscriptionVideo(item);
            expect(vid.contentDiv).toBe(lockupOf(item));
            expect(vid.getFadeTarget()).toBe(lockupOf(item));
        });
    });

    describe('the scan (removeWatchedAndAddButton)', () => {
        test('every video card, in the grid and in the shelf, gets the eye below its metadata', () => {
            setup({ hideWatched: true });
            uiCtx.removeWatchedAndAddButton();

            for (const id of [...GRID_IDS, 'testCow_004']) {
                const item = card(id);
                const container = item.querySelector('.subs-btn-container--bottom');
                expect(container).not.toBeNull();
                // after the lockup host, inside the lockup: clear of the title, date and ⋮
                expect(container.parentElement).toBe(lockupOf(item));
                expect(container.previousElementSibling.classList.contains('ytLockupViewModelVertical')).toBe(true);
                expect(item.querySelectorAll('#' + MARK_WATCHED_BTN)).toHaveLength(1);
            }
        });

        test('a scan again adds no second button', () => {
            setup({ hideWatched: true });
            uiCtx.removeWatchedAndAddButton();
            uiCtx.removeWatchedAndAddButton();
            for (const id of GRID_IDS) {
                expect(card(id).querySelectorAll('.subs-btn-container')).toHaveLength(1);
            }
        });

        test('the Short gets its button in its lockup, as on the old layout; the ad gets none', () => {
            setup({ hideWatched: true });
            uiCtx.removeWatchedAndAddButton();

            const short = card('testCowS_01');
            const shortLockup = short.querySelector(':scope > ytm-shorts-lockup-view-model-v2');
            expect(shortLockup.querySelector('#' + MARK_WATCHED_BTN)).not.toBeNull();
            expect(adCard().querySelector('.subs-btn-container, #' + METADATA_LINE)).toBeNull();
            expect(isHidden(adCard())).toBe(false);
        });

        test('with "Hide watched" on, videos stored as watched are hidden', () => {
            setup({ hideWatched: true, watched: ['testCow_002', 'testCow_004'] });
            uiCtx.removeWatchedAndAddButton();

            expect(GRID_IDS.map(id => isHidden(card(id)))).toEqual([false, true, false]);
            expect(isHidden(card('testCow_004'))).toBe(true);
        });

        test('with "Hide watched" off, they stay, dimmed, with "mark as unwatched"', () => {
            setup({ hideWatched: false, watched: ['testCow_002'] });
            uiCtx.removeWatchedAndAddButton();

            const item = card('testCow_002');
            expect(isHidden(item)).toBe(false);
            expect(lockupOf(item).classList.contains('semitransparent')).toBe(true);
            expect(item.querySelector('#' + MARK_UNWATCHED_BTN)).not.toBeNull();
            expect(item.querySelector('#' + MARK_WATCHED_BTN)).toBeNull();
            expect(lockupOf(card('testCow_001')).classList.contains('semitransparent')).toBe(false);
        });

        test('showing watched videos again brings them back dimmed; hiding again hides them', () => {
            setup({ hideWatched: true, watched: ['testCow_002'] });
            uiCtx.removeWatchedAndAddButton();
            expect(isHidden(card('testCow_002'))).toBe(true);

            // what switching "Hide watched" off does (hideWatchedChanged in subs.js)
            videoCtx.hideWatched = false;
            uiCtx.showWatched();
            uiCtx.removeWatchedAndAddButton();
            const item = card('testCow_002');
            expect(isHidden(item)).toBe(false);
            expect(lockupOf(item).classList.contains('semitransparent')).toBe(true);
            expect(item.querySelector('#' + MARK_UNWATCHED_BTN)).not.toBeNull();

            videoCtx.hideWatched = true;
            uiCtx.removeWatchedAndAddButton();
            expect(isHidden(card('testCow_002'))).toBe(true);
        });

        test('clicking the eye hides the card at once', () => {
            setup({ hideWatched: true });
            uiCtx.removeWatchedAndAddButton();

            card('testCow_003').querySelector('#' + MARK_WATCHED_BTN).click();

            expect(isHidden(card('testCow_003'))).toBe(true);
            expect(global.watchedVideos.wtestCow_003).toEqual(expect.any(Number));
            expect(GRID_IDS.slice(0, 2).map(id => isHidden(card(id)))).toEqual([false, false]);
        });

        test('clicking the eye with "Hide watched" off dims the card and swaps the button', () => {
            setup({ hideWatched: false });
            uiCtx.removeWatchedAndAddButton();

            const item = card('testCow_001');
            item.querySelector('#' + MARK_WATCHED_BTN).click();

            expect(isHidden(item)).toBe(false);
            expect(lockupOf(item).classList.contains('semitransparent')).toBe(true);
            expect(item.querySelector('#' + MARK_UNWATCHED_BTN)).not.toBeNull();
        });

        test('Hide Shorts hides the Short', () => {
            setup({ hideWatched: true, hideShorts: true });
            uiCtx.removeWatchedAndAddButton();
            expect(isHidden(card('testCowS_01'))).toBe(true);
            expect(GRID_IDS.map(id => isHidden(card(id)))).toEqual([false, false, false]);
        });

        test('"Mark all as watched" hides every loaded video, shows its notice, and Undo brings them back', () => {
            setup({ hideWatched: true });
            uiCtx.markAllAsWatched = subsCtx.markAllAsWatched;
            uiCtx.removeWatchedAndAddButton();

            subsCtx.markAllAsWatched();

            for (const id of [...GRID_IDS, 'testCow_004']) {
                expect(isHidden(card(id))).toBe(true);
                expect(global.watchedVideos['w' + id]).toEqual(expect.any(Number));
            }
            const notice = document.querySelector('#osasoft-better-subscriptions_mark-all-notice');
            expect(notice).not.toBeNull();
            // the 4 videos and the Short
            expect(notice.querySelector('.subs-mark-all-notice__text').textContent).toContain('Marked 5 videos as watched');

            document.querySelector('#osasoft-better-subscriptions_mark-all-undo').click();
            for (const id of [...GRID_IDS, 'testCow_004']) {
                const item = card(id);
                expect(isHidden(item)).toBe(false);
                expect(lockupOf(item).classList.contains('semitransparent')).toBe(false);
                expect(item.querySelectorAll('#' + MARK_WATCHED_BTN)).toHaveLength(1);
            }
            global.closeMarkAllNotice && global.closeMarkAllNotice();
        });

        test('a video in both "Most relevant" and the grid: clicking one eye hides both by the next scan', () => {
            setup({ hideWatched: true });
            const shelfLink = document.querySelectorAll('ytd-rich-shelf-renderer a[href*="testCow_004"]');
            shelfLink.forEach(a => a.setAttribute('href', '/watch?v=testCow_001'));
            uiCtx.removeWatchedAndAddButton();
            const [shelfCard, gridCard] = [...document.querySelectorAll('a[href="/watch?v=testCow_001"]')]
                .map(a => a.closest('ytd-rich-item-renderer'))
                .filter((c, i, all) => all.indexOf(c) === i);

            gridCard.querySelector('#' + MARK_WATCHED_BTN).click();
            expect(isHidden(gridCard)).toBe(true);
            // the other card waits for the periodic scan, on either layout
            expect(isHidden(shelfCard)).toBe(false);

            uiCtx.removeWatchedAndAddButton();
            expect(isHidden(shelfCard)).toBe(true);
        });
    });

    describe('compact button (the default): under the ⋮', () => {
        test('every video card gets the eye in a wrapper inside the lockup\'s ⋮ cell', () => {
            setup({ hideWatched: true, compact: true });
            uiCtx.removeWatchedAndAddButton();

            for (const id of [...GRID_IDS, 'testCow_004']) {
                const item = card(id);
                const container = item.querySelector('.subs-btn-container--compact');
                expect(container).not.toBeNull();
                expect(container.closest('.ytLockupMetadataViewModelMenuButton > .subs-btn-compact-wrapper')).not.toBeNull();
                expect(item.querySelector('.subs-btn-container--bottom')).toBeNull();
                expect(item.querySelectorAll('#' + MARK_WATCHED_BTN)).toHaveLength(1);
            }
        });

        test('clicking the compact eye hides the card', () => {
            setup({ hideWatched: true, compact: true });
            uiCtx.removeWatchedAndAddButton();
            card('testCow_002').querySelector('#' + MARK_WATCHED_BTN).click();
            expect(isHidden(card('testCow_002'))).toBe(true);
        });

        test('a card whose ⋮ arrives later gets the eye under it, not in the bottom row', async () => {
            setup({ hideWatched: true, compact: true, html: null });
            const tmp = document.createElement('div');
            tmp.innerHTML = feedHTML;
            const template = tmp.querySelector('a[href*="testCow_001"]').closest('ytd-rich-item-renderer');
            const menu = template.querySelector('.ytLockupMetadataViewModelMenuButton');
            const menuParent = menu.parentElement;
            menu.remove();
            document.getElementById('page').insertAdjacentHTML('beforeend',
                '<ytd-rich-grid-renderer class="style-scope ytd-two-column-browse-results-renderer">'
                + '<div id="contents" class="style-scope ytd-rich-grid-renderer"></div></ytd-rich-grid-renderer>');
            await initSubs();

            document.querySelector('ytd-rich-grid-renderer #contents').appendChild(template);
            await flushObserver();
            menuParent.appendChild(menu);
            await flushObserver();

            expect(template.querySelector('.ytLockupMetadataViewModelMenuButton .subs-btn-container--compact')).not.toBeNull();
            expect(template.querySelectorAll('#' + MARK_WATCHED_BTN)).toHaveLength(1);
        });
    });

    describe('the feed observer', () => {
        test('cards YouTube renders after init get the eye, and watched ones are hidden, before the next tick', async () => {
            setup({ hideWatched: true, watched: ['testCow_002'], html: null });
            await initSubs();

            document.getElementById('page').insertAdjacentHTML('beforeend', feedHTML);
            await flushObserver();

            expect(isHidden(card('testCow_002'))).toBe(true);
            for (const id of ['testCow_001', 'testCow_003', 'testCow_004']) {
                expect(card(id).querySelector('#' + MARK_WATCHED_BTN)).not.toBeNull();
            }
        });

        test('a card whose lockup arrives after the card itself is handled when it arrives', async () => {
            setup({ hideWatched: true, html: null });
            const tmp = document.createElement('div');
            tmp.innerHTML = feedHTML;
            const template = tmp.querySelector('a[href*="testCow_001"]').closest('ytd-rich-item-renderer');
            const lockup = lockupOf(template);
            lockup.remove();
            document.getElementById('page').insertAdjacentHTML('beforeend',
                '<ytd-rich-grid-renderer class="style-scope ytd-two-column-browse-results-renderer">'
                + '<div id="contents" class="style-scope ytd-rich-grid-renderer"></div></ytd-rich-grid-renderer>');
            await initSubs();

            const contents = document.querySelector('ytd-rich-grid-renderer #contents');
            contents.appendChild(template);
            await flushObserver();
            expect(template.querySelector('#' + MARK_WATCHED_BTN)).toBeNull();

            template.appendChild(lockup);
            await flushObserver();
            expect(template.querySelector('#' + MARK_WATCHED_BTN)).not.toBeNull();
        });
    });

    describe('channel Videos tab', () => {
        test('the card gets the eye, and clicking it hides the card', () => {
            setup({ hideWatched: true, html: channelHTML });
            uiCtx.removeWatchedAndAddButton();

            const item = card('testCowC_01');
            expect(item.matches(vidQuery())).toBe(true);
            expect(createSubscriptionVideo(item).videoId).toBe('testCowC_01');
            expect(videoCtx.getVideoTitle(item)).toBe('Test Cow Channel Video');

            item.querySelector('#' + MARK_WATCHED_BTN).click();
            expect(isHidden(item)).toBe(true);
        });
    });
});

describe('layout break warning on class-less cards (#314)', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        settings['settings.warn.layout.break'] = true;
        loadLayoutCheck();
    });

    test('a feed of class-less cards is recognised, not a break', () => {
        const browse = document.createElement('div');
        browse.innerHTML = feedHTML;
        const root = browse.querySelector('ytd-browse');
        const contents = root.querySelector('ytd-rich-grid-renderer > #contents');
        const template = contents.querySelector(':scope > ytd-rich-item-renderer');
        for (let i = 4; i < 10; i++) {
            const copy = template.cloneNode(true);
            const id = ('testCow_' + i).padEnd(11, '_');
            copy.querySelectorAll('a[href*="/watch?v="]').forEach(a => a.setAttribute('href', '/watch?v=' + id));
            contents.appendChild(copy);
        }
        document.body.appendChild(root);

        const layout = measureFeedLayout(root);
        expect(layout.youtubeVideos).toBe(9);
        // the 9 grid videos; the ad and the shelves are left out
        expect(layout.cards).toBe(9);
        expect(layout.videoIds).toBeGreaterThanOrEqual(9);
        expect(layout.broken).toBe(false);
    });
});
