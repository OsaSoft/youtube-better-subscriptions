/**
 * One classification of pages: the page handler (routing), vid.js (what the watch and Shorts pages
 * store), the toolbar popup's status and the layout check, loaded together as in the browser on a
 * tab whose URL the test sets. The feed itself (subs.js) is replaced by stubs: what matters here is
 * whether it is started.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { readBinding } = require('../helpers/load-source');

const ROOT = path.join(__dirname, '../..');
const SCRIPTS = ['util.js', 'common.js', 'channelExceptions.js', 'route.js', 'vid.js', 'layoutCheck.js',
    'popupStatus.js', 'pageHandler.js'];

const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';
const C = 'CCCCCCCCCCC';

const FEEDS_ON = {
    'settings.hide.watched.support.home': true,
    'settings.hide.watched.support.channel': true,
    'settings.hide.watched.support.playlist': true,
};
const FEEDS_OFF = {
    'settings.hide.watched.support.home': false,
    'settings.hide.watched.support.channel': false,
    'settings.hide.watched.support.playlist': false,
};

let tab;
let listeners;

// The content scripts on a tab showing url. tab.go() changes the URL as YouTube's navigation does.
function openTab(url, settings = {}) {
    let location = new URL(url);
    const calls = [];
    const context = {
        console, document, URL, URLSearchParams, MutationObserver, Date, Promise, JSON, Object, Array, Error,
        Set, Map, String, Number, Boolean, RegExp, Math, navigator,
        setTimeout, clearTimeout, setInterval, clearInterval,
        browser: global.browser,
        settings: { ...DEFAULT_SETTINGS, 'settings.warn.layout.break': true, ...settings },
        settingsLoaded: true,
        settingsLoadedCallbacks: [],
        settingsReady: Promise.resolve(),
        // the feed (subs.js, subs-ui.js), not part of this test
        feedObserver: null,
        hideWatched: true,
        HIDDEN_CLASS,
        hiddenVideoQuery: () => '.no-hidden-cards-here',
        isOnInactivePage: () => false,
        durationFilterMinutes: () => null,
        SubscriptionVideo: class {},
        stopSubs: jest.fn(() => {
            calls.push('stopSubs');
            context.feedObserver = null;
        }),
        initSubs: jest.fn(async () => {
            calls.push('initSubs');
            context.feedObserver = {};
        }),
        removeControlsOnNavigateStart: jest.fn(),
        restoreControlsAfterAbortedNavigation: jest.fn(),
    };
    Object.defineProperty(context, 'location', { get: () => location });
    context.window = {
        get location() {
            return location;
        },
        setInterval: (...args) => setInterval(...args),
        clearInterval: (...args) => clearInterval(...args),
        setTimeout: (...args) => setTimeout(...args),
        clearTimeout: (...args) => clearTimeout(...args),
    };
    vm.createContext(context);
    for (const file of SCRIPTS) {
        const filePath = path.join(ROOT, file);
        if (fs.existsSync(filePath)) {
            vm.runInContext(fs.readFileSync(filePath, 'utf8'), context, { filename: filePath });
        }
    }
    // no sync storage round trips: what is stored locally is what this test reads
    context.syncWatchedVideos = jest.fn();

    return {
        context,
        calls,
        // the extension starts once the settings have loaded
        start() {
            context.settingsLoadedCallbacks.forEach(callback => callback());
        },
        go(to) {
            location = new URL(to, location);
        },
        stored: () => Object.keys(browser._getLocalStore()).filter(key => /^[wn]/.test(key)).sort(),
        popup: () => context.getPopupStatus(),
    };
}

const fire = type => document.dispatchEvent(new Event(type));
const settle = () => jest.advanceTimersByTimeAsync(200);

beforeEach(() => {
    jest.useFakeTimers();
    browser._setLocalStore({});
    // the handlers' document listeners would otherwise outlive the test
    listeners = [];
    const add = document.addEventListener.bind(document);
    jest.spyOn(document, 'addEventListener').mockImplementation((type, fn, opts) => {
        listeners.push([type, fn, opts]);
        add(type, fn, opts);
    });
});

afterEach(() => {
    if (tab) {
        tab.context.stopLayoutCheck();
    }
    document.addEventListener.mockRestore();
    listeners.forEach(([type, fn, opts]) => document.removeEventListener(type, fn, opts));
    jest.useRealTimers();
    tab = null;
});

// What the page handler did with the page the tab was opened on, and what the popup says of it
async function visit(url, settings) {
    tab = openTab(url, settings);
    tab.start();
    await settle();
    return {
        feed: tab.calls.includes('initSubs'),
        stored: tab.stored(),
        popup: tab.popup(),
    };
}

describe('routing and the popup agree on every page (criterion 7)', () => {
    const PAGES = [
        // url, what the extension does there: feed kind, video stored, or nothing
        ['https://www.youtube.com/', { feed: 'home' }],
        ['https://www.youtube.com/feed/subscriptions', { feed: 'subscriptions' }],
        ['https://www.youtube.com/feed/subscriptions/', { feed: 'subscriptions' }],
        ['https://www.youtube.com/@name/videos', { feed: 'channel' }],
        ['https://www.youtube.com/@name/streams/', { feed: 'channel' }],
        ['https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv/videos?view=0&sort=dd', { feed: 'channel' }],
        ['https://www.youtube.com/c/name/videos', { feed: 'channel' }],
        ['https://www.youtube.com/user/name/streams', { feed: 'channel' }],
        ['https://www.youtube.com/playlist?list=PLabcdefgh', { feed: 'playlist' }],
        ['https://www.youtube.com/playlist?list=WL', { feed: 'playlist' }],
        ['https://www.youtube.com/playlist?list=LL', { feed: 'playlist' }],
        ['https://www.youtube.com/watch?v=' + A, { watch: A }],
        ['https://www.youtube.com/watch?list=LL&v=' + A, { watch: A }],
        ['https://www.youtube.com/watch?v=' + A + '&list=PLabcdefgh&index=2&pp=x&t=30s', { watch: A }],
        ['https://www.youtube.com/shorts/' + A, { short: A }],
        ['https://www.youtube.com/shorts/' + A + '?feature=share', { short: A }],
        ['https://m.youtube.com/watch?v=' + A, { watch: A }],
        ['https://m.youtube.com/shorts/' + A, { short: A }],
        ['https://youtube.com/watch?v=' + A, { watch: A }],
        ['https://www.youtube.com/@name/shorts', {}],
        ['https://www.youtube.com/@name', {}],
        ['https://www.youtube.com/@videos', {}],
        ['https://www.youtube.com/@name/playlists', {}],
        ['https://www.youtube.com/feed/subscriptions/shorts', {}],
        ['https://www.youtube.com/feed/history', {}],
        ['https://www.youtube.com/shorts', {}],
        ['https://www.youtube.com/shortsomething', {}],
        ['https://www.youtube.com/shorts/tooShort', {}],
        ['https://www.youtube.com/results?search_query=/videos', {}],
        ['https://www.youtube.com/results?search_query=%2Fshorts%2F' + A, {}],
        ['https://www.youtube.com/watch', {}],
        ['https://www.youtube.com/watch?v=tooShort', {}],
        ['https://www.youtube.com/watch?list=LL', {}],
        ['https://www.youtube.com/playlist', {}],
        ['https://www.youtube.com/playlist?list=', {}],
        ['https://music.youtube.com/', {}],
        ['https://music.youtube.com/watch?v=' + A, {}],
        ['https://music.youtube.com/playlist?list=PLabcdefgh', {}],
        ['https://studio.youtube.com/channel/UCabcdefghijklmnopqrstuv/videos', {}],
        ['https://tv.youtube.com/feed/subscriptions', {}],
        ['https://somewhere.youtube.com/shorts/' + A, {}],
    ];

    describe.each([['feed pages turned on', FEEDS_ON], ['feed pages turned off', FEEDS_OFF]])('%s', (_, feedSettings) => {
        test.each(PAGES)('%s', async (url, expected) => {
            const settings = { ...feedSettings, 'settings.hide.watched.auto.store': true };
            const { feed, stored, popup } = await visit(url, settings);
            const turnedOn = expected.feed === 'subscriptions' || (expected.feed && feedSettings === FEEDS_ON);

            // routing: the feed starts, the video is stored, or nothing happens
            expect(feed).toBe(Boolean(turnedOn));
            const video = expected.watch || expected.short;
            expect(stored).toEqual(video ? ['w' + video] : []);

            // the popup says the same
            if (turnedOn) {
                expect(popup).toEqual(expect.objectContaining({ pageKind: 'feed', feedPage: expected.feed }));
            } else if (video) {
                expect(popup).toEqual({ pageKind: expected.watch ? 'watch' : 'short', feedPage: null, recordsWatched: true });
            } else {
                // a feed page turned off in settings says which one it is
                expect(popup).toEqual({ pageKind: 'inactive', feedPage: expected.feed || null });
            }

            // before the settings load, the popup expects the feed on exactly the feed pages
            tab.context.settingsLoaded = false;
            if (!video) {
                expect(tab.popup()).toEqual({ pageKind: expected.feed ? 'loading' : 'inactive', feedPage: expected.feed || null });
            }
        });
    });

    test('a watch or Shorts page not recorded (auto-store off) says so', async () => {
        tab = openTab('https://www.youtube.com/watch?v=' + A, { 'settings.hide.watched.auto.store': false });
        expect(tab.popup()).toEqual({ pageKind: 'watch', feedPage: null, recordsWatched: false });
        tab.go('/shorts/' + B);
        expect(tab.popup()).toEqual({ pageKind: 'short', feedPage: null, recordsWatched: false });
    });
});

describe('nothing is stored with "store watched videos automatically" off (criterion 8)', () => {
    test.each([
        'https://www.youtube.com/watch?v=' + A,
        'https://www.youtube.com/shorts/' + A,
        'https://www.youtube.com/@name/shorts',
        'https://www.youtube.com/feed/subscriptions/shorts',
    ])('%s', async url => {
        const { stored } = await visit(url, { 'settings.hide.watched.auto.store': false });
        expect(stored).toEqual([]);
    });
});

describe('hosts other than www., m. and youtube.com (criterion 15)', () => {
    test.each([
        'https://music.youtube.com/',
        'https://music.youtube.com/feed/subscriptions',
        'https://music.youtube.com/playlist?list=PLabcdefgh',
        'https://music.youtube.com/channel/UCabcdefghijklmnopqrstuv/videos',
        'https://music.youtube.com/watch?v=' + A,
        'https://music.youtube.com/shorts/' + A,
        'https://studio.youtube.com/watch?v=' + A,
        'https://studio.youtube.com/feed/subscriptions',
        'https://tv.youtube.com/',
    ])('%s: no feed, nothing stored, popup inactive, also after a navigation', async url => {
        const { stored, popup } = await visit(url, { ...FEEDS_ON, 'settings.hide.watched.auto.store': true });

        expect(tab.calls).toEqual([]);
        expect(stored).toEqual([]);
        expect(popup).toEqual({ pageKind: 'inactive', feedPage: null });

        fire('yt-navigate-start');
        tab.go('/watch?v=' + B);
        fire('yt-navigate-finish');
        await settle();
        expect(tab.calls).toEqual([]);
        expect(tab.stored()).toEqual([]);
    });

    test('the layout check doesn\'t run on another host\'s subscriptions page', () => {
        tab = openTab('https://music.youtube.com/feed/subscriptions');
        tab.context.startLayoutCheck();
        expect(readBinding(tab.context, 'layoutCheckTimer')).toBeNull();
    });

    test('the layout check runs on the subscriptions feed of www.youtube.com', () => {
        tab = openTab('https://www.youtube.com/feed/subscriptions');
        tab.context.startLayoutCheck();
        expect(readBinding(tab.context, 'layoutCheckTimer')).not.toBeNull();
    });
});

describe('navigation (criteria 4, 17, 18)', () => {
    const settings = { 'settings.hide.watched.auto.store': true, ...FEEDS_ON };

    test('watch → watch, Back and Forward: each video opened is stored', async () => {
        tab = openTab('https://www.youtube.com/watch?v=' + A, settings);
        tab.start();
        await settle();
        for (const next of ['/watch?v=' + B + '&pp=x', '/watch?v=' + A, '/watch?v=' + B + '&list=LL', '/watch?v=' + C]) {
            fire('yt-navigate-start');
            tab.go(next);
            fire('yt-navigate-finish');
            await settle();
        }
        expect(tab.stored()).toEqual(['w' + A, 'w' + B, 'w' + C]);
        expect(tab.popup()).toEqual({ pageKind: 'watch', feedPage: null, recordsWatched: true });
    });

    test('a yt-navigate-finish without a start is handled when the page changed: another video', async () => {
        tab = openTab('https://www.youtube.com/watch?v=' + A, settings);
        tab.start();
        await settle();

        tab.go('/watch?v=' + B);
        fire('yt-navigate-finish');
        await settle();

        expect(tab.stored()).toEqual(['w' + A, 'w' + B]);
    });

    test('… another playlist', async () => {
        tab = openTab('https://www.youtube.com/playlist?list=PLxxxxxxxx', settings);
        tab.start();
        await settle();
        expect(tab.calls).toEqual(['stopSubs', 'initSubs']);

        tab.go('/playlist?list=PLyyyyyyyy');
        fire('yt-navigate-finish');
        await settle();

        expect(tab.calls).toEqual(['stopSubs', 'initSubs', 'stopSubs', 'initSubs']);
    });

    test('… a Short and the watch page of the same video', async () => {
        tab = openTab('https://www.youtube.com/shorts/' + A, settings);
        tab.start();
        await settle();
        browser._setLocalStore({});
        vm.runInContext('watchedVideos = {}', tab.context);

        tab.go('/watch?v=' + A);
        fire('yt-navigate-finish');
        await settle();

        expect(tab.stored()).toEqual(['w' + A]);
    });

    test('and ignored when it didn\'t: a timestamp, hash or the playlist context', async () => {
        tab = openTab('https://www.youtube.com/watch?v=' + A, settings);
        tab.start();
        await settle();
        expect(tab.calls).toEqual(['stopSubs']);

        for (const same of ['/watch?v=' + A + '&t=30s', '/watch?v=' + A + '&t=30s#c', '/watch?list=PLxxxxxxxx&v=' + A + '&playnext=1']) {
            tab.go(same);
            fire('yt-navigate-finish');
            await settle();
        }
        expect(tab.calls).toEqual(['stopSubs']);
    });

    test('… channel sort parameters', async () => {
        tab = openTab('https://www.youtube.com/@name/videos', settings);
        tab.start();
        await settle();

        tab.go('/@name/videos?view=0&sort=p');
        fire('yt-navigate-finish');
        await settle();
        expect(tab.calls).toEqual(['stopSubs', 'initSubs']);

        tab.go('/@name/streams');
        fire('yt-navigate-finish');
        await settle();
        expect(tab.calls).toEqual(['stopSubs', 'initSubs', 'stopSubs', 'initSubs']);
    });

    test('after a yt-navigate-start the same page is handled again (the feed is rebuilt)', async () => {
        tab = openTab('https://www.youtube.com/feed/subscriptions', settings);
        tab.start();
        await settle();

        fire('yt-navigate-start');
        fire('yt-navigate-finish');
        await settle();

        expect(tab.calls).toEqual(['stopSubs', 'initSubs', 'stopSubs', 'initSubs']);
    });

    test('a page change still pending when the next navigation starts is dropped: that navigation\'s finish rebuilds', async () => {
        tab = openTab('https://www.youtube.com/feed/subscriptions', settings);
        tab.start();
        await settle();

        fire('yt-navigate-start');
        fire('yt-navigate-finish');
        await jest.advanceTimersByTimeAsync(25);
        // the user navigates again before the first finish was handled
        fire('yt-navigate-start');
        await jest.advanceTimersByTimeAsync(150);
        // nothing is rebuilt on the page being left
        expect(tab.calls).toEqual(['stopSubs', 'initSubs']);

        fire('yt-navigate-finish');
        await settle();
        expect(tab.calls).toEqual(['stopSubs', 'initSubs', 'stopSubs', 'initSubs']);
    });

    test('a navigation that never finishes restores the controls of the same page', async () => {
        tab = openTab('https://www.youtube.com/feed/subscriptions?flow=1', settings);
        tab.start();
        await settle();

        fire('yt-navigate-start');
        tab.go('/feed/subscriptions');
        await jest.advanceTimersByTimeAsync(5000);

        expect(tab.context.restoreControlsAfterAbortedNavigation).toHaveBeenCalledTimes(1);
        expect(tab.calls).toEqual(['stopSubs', 'initSubs']);
    });

    describe('with YouTube\'s progress bar (yt-page-navigation-progress) on the page at start', () => {
        let progress;

        beforeEach(() => {
            progress = document.createElement('yt-page-navigation-progress');
            progress.setAttribute('hidden', '');
            document.body.appendChild(progress);
        });

        afterEach(() => progress.remove());

        test('yt-navigate-finish still handles the next page', async () => {
            tab = openTab('https://www.youtube.com/watch?v=' + A, settings);
            tab.start();
            await settle();

            fire('yt-navigate-start');
            tab.go('/watch?v=' + B);
            fire('yt-navigate-finish');
            await settle();

            expect(tab.stored()).toEqual(['w' + A, 'w' + B]);
        });

        test('the progress bar is a second trigger, and the two handle a page once', async () => {
            tab = openTab('https://www.youtube.com/watch?v=' + A, settings);
            tab.start();
            await settle();

            // the progress bar alone
            fire('yt-navigate-start');
            tab.go('/feed/subscriptions');
            progress.setAttribute('aria-valuenow', '100');
            progress.removeAttribute('hidden');
            await settle();
            expect(tab.calls).toEqual(['stopSubs', 'stopSubs', 'initSubs']);

            // both, at once and the progress bar late
            fire('yt-navigate-start');
            tab.go('/@name/videos');
            fire('yt-navigate-finish');
            progress.setAttribute('hidden', '');
            await settle();
            progress.removeAttribute('hidden');
            await settle();
            expect(tab.calls).toEqual(['stopSubs', 'stopSubs', 'initSubs', 'stopSubs', 'initSubs']);
        });
    });
});
