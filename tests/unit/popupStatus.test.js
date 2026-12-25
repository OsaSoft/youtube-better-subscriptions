/**
 * Tests for popupStatus.js: what the content script tells the toolbar popup (#308)
 */

const { loadUtil, loadQueries, loadSource } = require('../helpers/load-source');

describe('popupStatus.js', () => {
    let context;
    let listener;
    let path;

    function card(reason, { hidden = true, parent = document.body } = {}) {
        const item = document.createElement('ytd-rich-item-renderer');
        if (hidden) {
            item.classList.add(HIDDEN_CLASS);
            item.style.display = 'none';
        }
        if (reason) {
            item.dataset.ybsHiddenReason = reason;
        }
        parent.appendChild(item);
        return item;
    }

    beforeEach(() => {
        document.body.innerHTML = '';
        loadUtil();
        global.HIDDEN_CLASS = PREFIX + 'hidden';
        loadQueries();
        path = '/feed/subscriptions';
        listener = null;
        context = loadSource('popupStatus.js', {
            log: global.log,
            logError: jest.fn(),
            HIDDEN_CLASS: global.HIDDEN_CLASS,
            isOnInactivePage: global.isOnInactivePage,
            // the page: path, with the host and query of context.location
            getCurrentRoute: () => parseRoute('https://' + context.location.hostname + path + (context.location.search || '')),
            POPUP_STATUS_ACTION: 'ybs-popup-status',
            POPUP_SET_HIDE_WATCHED_ACTION: 'ybs-popup-set-hide-watched',
            location: { hostname: 'www.youtube.com' },
            settings: { 'settings.hide.watched.support.home': false, 'settings.hide.watched.support.channel': true },
            settingsLoaded: true,
            feedObserver: {},
            hidden: [],
            watchedVideos: {},
            // the rule that hides a card now: data-current-reason in these tests
            SubscriptionVideo: class {
                constructor(item) { this.item = item; }
                hideReason() { return this.item.dataset.currentReason || null; }
            },
            hideWatched: true,
            hideWatchedChanged: jest.fn(function () { context.hideWatched = !context.hideWatched; }),
            durationFilterMinutes: (enabledKey) => (enabledKey.includes('shorter') ? 5 : null),
            brwsr: { runtime: { id: 'ext-id', onMessage: { addListener: jest.fn(fn => { listener = fn; }) } } },
        });
    });

    describe('countHiddenVideos', () => {
        test('counts a card under the rule that hides it now, else the one that hid it', () => {
            const short = card('shorts');
            short.dataset.currentReason = 'watched'; // a hidden Short since marked watched
            const partial = card('duration-shorter'); // no full rule applies to what it shows now

            expect(context.countHiddenVideos([short, partial])).toEqual({
                counts: { watched: 1, 'duration-shorter': 1 },
                total: 2,
            });
        });

        test('counts each hidden card once under its reason', () => {
            const watched = card('watched');
            const items = [watched, watched, card('watched'), card('shorts'), card('duration-shorter')];

            expect(context.countHiddenVideos(items)).toEqual({
                counts: { watched: 2, shorts: 1, 'duration-shorter': 1 },
                total: 4,
            });
        });

        test('leaves out cards shown again, removed, or on a page visited earlier', () => {
            const shown = card('watched', { hidden: false });
            const removed = card('watched');
            removed.remove();
            const oldPage = document.createElement('ytd-browse');
            oldPage.setAttribute('hidden', '');
            document.body.appendChild(oldPage);
            const onOldPage = card('shorts', { parent: oldPage });

            expect(context.countHiddenVideos([shown, removed, onOldPage, card('live')])).toEqual({
                counts: { live: 1 },
                total: 1,
            });
        });
    });

    describe('getPopupStatus', () => {
        test('on a filtered feed: counts, switch state and duration limits', () => {
            context.hidden = [card('watched'), card('title-pattern')];

            expect(context.getPopupStatus()).toEqual({
                pageKind: 'feed',
                feedPage: 'subscriptions',
                hideWatched: true,
                counts: { watched: 1, 'title-pattern': 1 },
                total: 2,
                durationMinutes: { shorter: 5, longer: null },
            });
        });

        test('a feed page turned off in settings is inactive, without counts', () => {
            path = '';
            context.hidden = [card('watched')];

            expect(context.getPopupStatus()).toEqual({ pageKind: 'inactive', feedPage: 'home' });
        });

        test('a page that is no feed is inactive', () => {
            path = '/results';

            expect(context.getPopupStatus()).toEqual({ pageKind: 'inactive', feedPage: null });
        });

        test('watch and Shorts pages, and whether they record the video as watched', () => {
            path = '/watch';
            context.location = { hostname: 'www.youtube.com', search: '?v=abcdefghijk' };
            expect(context.getPopupStatus()).toEqual({ pageKind: 'watch', feedPage: null, recordsWatched: false });
            context.watchedVideos = { wabcdefghijk: 1 };
            path = '/shorts/abcdefghijk';
            expect(context.getPopupStatus()).toEqual({ pageKind: 'short', feedPage: null, recordsWatched: true });
            // a channel's Shorts tab plays no video
            path = '/@channel/shorts';
            expect(context.getPopupStatus()).toEqual({ pageKind: 'inactive', feedPage: null });
        });

        test('a feed that is turned on but not set up yet is loading', () => {
            path = '/@channel/videos';
            context.feedObserver = null;
            expect(context.getPopupStatus()).toEqual({ pageKind: 'loading', feedPage: 'channel' });

            context.settingsLoaded = false;
            path = '/feed/subscriptions';
            expect(context.getPopupStatus()).toEqual({ pageKind: 'loading', feedPage: 'subscriptions' });
        });

        test('YouTube Music playlists are not filtered', () => {
            path = '/playlist';
            context.location = { hostname: 'music.youtube.com' };
            context.settings['settings.hide.watched.support.playlist'] = true;

            expect(context.getPopupStatus()).toEqual({ pageKind: 'inactive', feedPage: null });
        });
    });

    describe('messages', () => {
        test('answers the status request', () => {
            const sendResponse = jest.fn();
            listener({ action: 'ybs-popup-status' }, { id: 'ext-id' }, sendResponse);

            expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ pageKind: 'feed', total: 0 }));
        });

        test('switches Hide watched the way the in-page switch does, and answers the new status', () => {
            const sendResponse = jest.fn();
            listener({ action: 'ybs-popup-set-hide-watched', value: false }, { id: 'ext-id' }, sendResponse);

            expect(context.hideWatchedChanged).toHaveBeenCalledTimes(1);
            expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ hideWatched: false }));
        });

        test('setting Hide watched to its current value changes nothing', () => {
            const sendResponse = jest.fn();
            listener({ action: 'ybs-popup-set-hide-watched', value: true }, { id: 'ext-id' }, sendResponse);

            expect(context.hideWatchedChanged).not.toHaveBeenCalled();
            expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ hideWatched: true }));
        });

        test('does not switch Hide watched on a page that is not filtered', () => {
            path = '/watch';
            context.location = { hostname: 'www.youtube.com', search: '?v=abcdefghijk' };
            context.feedObserver = null;
            const sendResponse = jest.fn();
            listener({ action: 'ybs-popup-set-hide-watched', value: false }, { id: 'ext-id' }, sendResponse);

            expect(context.hideWatchedChanged).not.toHaveBeenCalled();
            expect(sendResponse).toHaveBeenCalledWith({ pageKind: 'watch', feedPage: null, recordsWatched: false });
        });

        test('ignores other messages and other senders', () => {
            const sendResponse = jest.fn();
            listener({ action: 'openOptionsPage' }, { id: 'ext-id' }, sendResponse);
            listener({ action: 'ybs-popup-status' }, { id: 'someone-else' }, sendResponse);

            expect(sendResponse).not.toHaveBeenCalled();
        });
    });
});
