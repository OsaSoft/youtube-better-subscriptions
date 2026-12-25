/**
 * Layout break warning (#307): the extension tells the user when YouTube shows videos on the
 * subscriptions feed but the extension recognises none of them, and never otherwise.
 */

const fs = require('fs');
const path = require('path');
const { loadLayoutCheck } = require('../helpers/load-source');

const fixtureHTML = fs.readFileSync(
    path.join(__dirname, '../fixtures/subscription-feed-2026-11-camel.html'),
    'utf8'
);

const CHROME_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// A grid card from the live feed (fixture), as the template for feeds of any size
function cardTemplate() {
    const holder = document.createElement('div');
    holder.innerHTML = fixtureHTML;
    return holder.querySelector('ytd-rich-item-renderer');
}

function videoId(i) {
    return ('vid' + i).padEnd(11, '_');
}

function buildCard(i) {
    const card = cardTemplate().cloneNode(true);
    card.querySelectorAll('a[href*="/watch?v="]').forEach(a => a.setAttribute('href', '/watch?v=' + videoId(i) + '&pp=x'));
    card.querySelectorAll('h3[title]').forEach(h => h.setAttribute('title', 'Secret title ' + i));
    return card;
}

// <ytd-browse page-subtype="subscriptions"> with `count` grid cards and optional shelves
function buildFeed({ count = 12, hidden = false, shelves = '' } = {}) {
    const browse = document.createElement('ytd-browse');
    browse.setAttribute('page-subtype', 'subscriptions');
    if (hidden) {
        browse.setAttribute('hidden', '');
    }
    browse.innerHTML = '<div id="primary"><ytd-rich-grid-renderer class="style-scope ytd-two-column-browse-results-renderer">'
        + '<div id="contents" class="style-scope ytd-rich-grid-renderer">' + shelves + '</div></ytd-rich-grid-renderer></div>';
    const contents = browse.querySelector('#contents');
    for (let i = 0; i < count; i++) {
        contents.appendChild(buildCard(i));
    }
    document.body.appendChild(browse);
    return browse;
}

// A YouTube change the extension doesn't know: the cards lose the classes queries.js relies on
function breakLayout(root = document) {
    root.querySelectorAll('ytd-rich-item-renderer').forEach(card => card.removeAttribute('class'));
}

function shelf(cards, { shorts = false } = {}) {
    const items = cards.map(i => shorts
        ? '<ytd-rich-item-renderer class="style-scope ytd-rich-shelf-renderer"><a href="/shorts/' + videoId(i) + '">s</a></ytd-rich-item-renderer>'
        : '<ytd-rich-item-renderer><yt-lockup-view-model><a href="/watch?v=' + videoId(i) + '">v</a></yt-lockup-view-model></ytd-rich-item-renderer>'
    ).join('');
    return '<ytd-rich-section-renderer class="style-scope ytd-rich-grid-renderer"><div id="content">'
        + '<ytd-rich-shelf-renderer' + (shorts ? ' is-shorts' : '') + '><div id="dismissible"><div id="contents">'
        + items + '</div></div></ytd-rich-shelf-renderer></div></ytd-rich-section-renderer>';
}

async function flushPromises() {
    for (let i = 0; i < 5; i++) {
        await Promise.resolve();
    }
}

// Runs the check for `seconds` (one sample every 2 s)
async function runCheck(seconds) {
    for (let t = 0; t < seconds * 1000; t += LAYOUT_CHECK_INTERVAL_MS) {
        jest.advanceTimersByTime(LAYOUT_CHECK_INTERVAL_MS);
        await flushPromises();
    }
}

function banner() {
    return document.getElementById(LAYOUT_WARNING_ID);
}

describe('layout break warning (#307)', () => {
    let onSubscriptions;

    beforeEach(() => {
        jest.useFakeTimers();
        document.body.innerHTML = '';
        browser._setLocalStore({});
        settings['settings.warn.layout.break'] = true;
        onSubscriptions = true;
        global.getCurrentRoute = () => parseRoute(onSubscriptions ? '/feed/subscriptions' : '/watch?v=AAAAAAAAAAA');
        Object.defineProperty(navigator, 'userAgent', { value: CHROME_UA, configurable: true });
        browser.runtime.getManifest.mockReturnValue({ version: '0.30.1' });
        loadLayoutCheck();
    });

    afterEach(() => {
        stopLayoutCheck();
        jest.useRealTimers();
    });

    describe('measureFeedLayout', () => {
        test('a feed the extension recognises is not broken', () => {
            buildFeed({ count: 12 });
            expect(measureFeedLayout()).toEqual({ youtubeVideos: 12, cards: 12, videoIds: 12, broken: false });
        });

        test('cards the extension no longer recognises are a break', () => {
            buildFeed({ count: 12 });
            breakLayout();
            expect(measureFeedLayout()).toEqual({ youtubeVideos: 12, cards: 0, videoIds: 0, broken: true });
        });

        test('cards whose video ids the extension can no longer read are a break', () => {
            buildFeed({ count: 12 });
            // YouTube puts the channel link first: getVideoId() reads the wrong link
            document.querySelectorAll('ytd-rich-item-renderer yt-lockup-view-model').forEach(lockup => {
                lockup.insertAdjacentHTML('afterbegin', '<a href="/@someone">c</a>');
            });
            const layout = measureFeedLayout();
            expect(layout.youtubeVideos).toBe(12);
            expect(layout.cards).toBe(12);
            expect(layout.videoIds).toBe(0);
            expect(layout.broken).toBe(true);
        });

        test('videos linked as /watch?list=…&v=… count, once each, shelves left out (criterion 16)', () => {
            const browse = buildFeed({ count: LAYOUT_CHECK_MIN_VIDEOS, shelves: shelf([20, 21]) });
            browse.querySelectorAll('ytd-rich-item-renderer a[href*="/watch?v="]').forEach(a => {
                const id = new URL(a.getAttribute('href'), 'https://www.youtube.com').searchParams.get('v');
                a.setAttribute('href', '/watch?list=PLabcdefgh&index=2&v=' + id);
            });
            // a video linked twice, and links that name no video
            browse.querySelector('#contents').insertAdjacentHTML('beforeend',
                '<a href="/watch?list=PLabcdefgh&v=' + videoId(0) + '">again</a>'
                + '<a href="/watch?list=PLabcdefgh">no video</a><a href="/watch?v=tooShort">bad</a>'
                // read as a card's link is: an ad's link names no video
                + '<a href="/watch?v=adAAAAAAAAA&adurl=x">ad</a>');
            // /watch/ is the watch page too
            const first = browse.querySelector('ytd-rich-item-renderer a[href*="/watch?"]');
            first.setAttribute('href', first.getAttribute('href').replace('/watch?', '/watch/?'));
            breakLayout();

            expect(measureFeedLayout()).toEqual({ youtubeVideos: LAYOUT_CHECK_MIN_VIDEOS, cards: 0, videoIds: 0, broken: true });
        });

        test('cards the extension hid still count as recognised', () => {
            buildFeed({ count: 12 });
            document.querySelectorAll('ytd-rich-item-renderer').forEach(card => {
                card.classList.add(HIDDEN_CLASS);
                card.style.display = 'none';
            });
            expect(measureFeedLayout()).toMatchObject({ youtubeVideos: 12, cards: 12, broken: false });
        });

        test('an empty feed is not a break', () => {
            buildFeed({ count: 0 });
            expect(measureFeedLayout()).toMatchObject({ youtubeVideos: 0, broken: false });
        });

        test('a few videos never count as a break', () => {
            buildFeed({ count: LAYOUT_CHECK_MIN_VIDEOS - 1 });
            breakLayout();
            expect(measureFeedLayout().broken).toBe(false);
        });

        test('a feed with only Shorts shelves is not a break', () => {
            buildFeed({ count: 0, shelves: shelf([1, 2, 3, 4, 5, 6, 7, 8], { shorts: true }) + shelf([9, 10, 11, 12, 13, 14], { shorts: true }) });
            expect(measureFeedLayout()).toMatchObject({ youtubeVideos: 0, broken: false });
        });

        test('the "Most relevant" shelf is left out of both counts', () => {
            buildFeed({ count: 0, shelves: shelf([1, 2, 3, 4, 5, 6, 7, 8]) });
            expect(measureFeedLayout()).toMatchObject({ youtubeVideos: 0, cards: 0, broken: false });
        });

        test('a page visited earlier, kept hidden by YouTube, is not looked at', () => {
            buildFeed({ count: 12, hidden: true });
            breakLayout();
            expect(measureFeedLayout()).toMatchObject({ youtubeVideos: 0, broken: false });
        });
    });

    describe('startLayoutCheck', () => {
        test('shows the banner after the feed stayed broken for about 10 seconds', async () => {
            buildFeed({ count: 12 });
            breakLayout();
            startLayoutCheck();

            await runCheck(8);
            expect(banner()).toBeNull();

            await runCheck(2);
            expect(banner()).not.toBeNull();
            // the message goes in after the banner, so screen readers announce it
            jest.advanceTimersByTime(100);
            expect(banner().textContent).toContain(LAYOUT_WARNING_STRINGS.message);
        });

        test('a normal feed never shows it', async () => {
            buildFeed({ count: 12 });
            startLayoutCheck();
            await runCheck(130);
            expect(banner()).toBeNull();
        });

        test('a feed where every video is hidden as watched never shows it', async () => {
            buildFeed({ count: 12 });
            document.querySelectorAll('ytd-rich-item-renderer').forEach(card => {
                card.classList.add(HIDDEN_CLASS);
                card.style.display = 'none';
            });
            startLayoutCheck();
            await runCheck(30);
            expect(banner()).toBeNull();
        });

        test('a slow load never shows it: an empty feed for a while, then videos the extension recognises', async () => {
            const feed = buildFeed({ count: 0 });
            startLayoutCheck();
            await runCheck(20);
            const contents = feed.querySelector('#contents');
            for (let i = 0; i < 12; i++) {
                contents.appendChild(buildCard(i));
            }
            await runCheck(30);
            expect(banner()).toBeNull();
        });

        test('cards briefly unrecognised while they render never show it', async () => {
            buildFeed({ count: 12 });
            const classes = [...document.querySelectorAll('ytd-rich-item-renderer')].map(c => c.getAttribute('class'));
            breakLayout();
            startLayoutCheck();
            await runCheck(6);
            document.querySelectorAll('ytd-rich-item-renderer').forEach((c, i) => c.setAttribute('class', classes[i]));
            await runCheck(30);
            expect(banner()).toBeNull();
        });

        test('leaving the feed mid-check never shows it', async () => {
            buildFeed({ count: 12 });
            breakLayout();
            startLayoutCheck();
            await runCheck(6);
            // stopSubs() on navigation
            stopLayoutCheck();
            await runCheck(30);
            expect(banner()).toBeNull();
        });

        test('a URL change away from the feed stops the check', async () => {
            buildFeed({ count: 12 });
            breakLayout();
            startLayoutCheck();
            await runCheck(6);
            onSubscriptions = false;
            await runCheck(30);
            expect(banner()).toBeNull();
        });

        test('leaving the feed while the rate limit is read never shows it', async () => {
            buildFeed({ count: 12 });
            breakLayout();
            let release;
            browser.storage.local.get.mockImplementationOnce((keys, callback) => { release = () => callback({}); });
            startLayoutCheck();
            await runCheck(10);
            expect(release).toBeDefined();
            stopLayoutCheck();
            release();
            await flushPromises();
            expect(banner()).toBeNull();
        });

        test('signed out, never shows it', async () => {
            document.body.innerHTML = '<ytd-masthead><a href="https://accounts.google.com/ServiceLogin?x">Sign in</a></ytd-masthead>';
            buildFeed({ count: 12 });
            breakLayout();
            startLayoutCheck();
            await runCheck(30);
            expect(banner()).toBeNull();
        });

        test('only on the subscriptions feed', async () => {
            onSubscriptions = false;
            buildFeed({ count: 12 });
            breakLayout();
            startLayoutCheck();
            await runCheck(30);
            expect(banner()).toBeNull();
        });

        test('with the setting off, never shows it', async () => {
            settings['settings.warn.layout.break'] = false;
            buildFeed({ count: 12 });
            breakLayout();
            startLayoutCheck();
            await runCheck(30);
            expect(banner()).toBeNull();
        });

        test('YouTube starting a navigation stops the check', async () => {
            buildFeed({ count: 12 });
            breakLayout();
            startLayoutCheck();
            await runCheck(6);
            document.dispatchEvent(new Event('yt-navigate-start'));
            await runCheck(30);
            expect(banner()).toBeNull();
        });

        test('a tab opened in the background is checked once it is shown', async () => {
            buildFeed({ count: 12 });
            breakLayout();
            Object.defineProperty(document, 'hidden', { value: true, configurable: true });
            try {
                startLayoutCheck();
                await runCheck(300);
            } finally {
                delete document.hidden;
            }
            await runCheck(10);
            expect(banner()).not.toBeNull();
        });

        test('a background tab doesn\'t count towards the break', async () => {
            buildFeed({ count: 12 });
            breakLayout();
            Object.defineProperty(document, 'hidden', { value: true, configurable: true });
            try {
                startLayoutCheck();
                await runCheck(30);
                expect(banner()).toBeNull();
            } finally {
                delete document.hidden;
            }
        });
    });

    describe('rate limit', () => {
        async function triggerBreak() {
            document.body.innerHTML = '';
            buildFeed({ count: 12 });
            breakLayout();
            startLayoutCheck();
            await runCheck(10);
        }

        test('shown at most once per version per day, remembered in storage.local', async () => {
            jest.setSystemTime(new Date(2026, 11, 2, 10, 0));
            await triggerBreak();
            expect(banner()).not.toBeNull();
            expect(browser._getLocalStore()[LAYOUT_WARNING_SHOWN_KEY]).toEqual({ version: '0.30.1', day: '2026-12-02' });

            // reload the same day
            await triggerBreak();
            expect(banner()).toBeNull();

            // the next day
            jest.setSystemTime(new Date(2026, 11, 3, 9, 0));
            await triggerBreak();
            expect(banner()).not.toBeNull();
        });

        test('a new version shows it again the same day', async () => {
            jest.setSystemTime(new Date(2026, 11, 2, 10, 0));
            browser._setLocalStore({ [LAYOUT_WARNING_SHOWN_KEY]: { version: '0.30.0', day: '2026-12-02' } });
            await triggerBreak();
            expect(banner()).not.toBeNull();
        });

        test('shouldShowLayoutWarning', () => {
            expect(shouldShowLayoutWarning(undefined, '1.0', '2026-12-02')).toBe(true);
            expect(shouldShowLayoutWarning({ version: '1.0', day: '2026-12-02' }, '1.0', '2026-12-02')).toBe(false);
            expect(shouldShowLayoutWarning({ version: '1.0', day: '2026-12-01' }, '1.0', '2026-12-02')).toBe(true);
            expect(shouldShowLayoutWarning({ version: '0.9', day: '2026-12-02' }, '1.0', '2026-12-02')).toBe(true);
        });

        test('the stored key is not mistaken for a watched video', () => {
            expect(LAYOUT_WARNING_SHOWN_KEY.length).not.toBe(12);
            expect(LAYOUT_WARNING_SHOWN_KEY.length).not.toBe(11);
        });
    });

    describe('banner', () => {
        async function showBanner() {
            buildFeed({ count: 12 });
            breakLayout();
            startLayoutCheck();
            await runCheck(10);
            return banner();
        }

        test('reports version, browser, page and counts, and nothing personal', async () => {
            const link = (await showBanner()).querySelector('a');
            expect(link.textContent).toBe(LAYOUT_WARNING_STRINGS.report);
            expect(link.getAttribute('target')).toBe('_blank');
            expect(link.getAttribute('rel')).toContain('noopener');

            const url = new URL(link.href);
            expect(url.origin + url.pathname).toBe('https://github.com/OsaSoft/youtube-better-subscriptions/issues/new');
            const title = url.searchParams.get('title');
            const body = url.searchParams.get('body');
            expect(title).toContain('0.30.1');
            expect(body).toContain('Extension version: 0.30.1');
            expect(body).toContain('Browser: Chrome 131');
            expect(body).toContain('Page: subscriptions feed');
            expect(body).toContain('Videos YouTube shows: 12');
            expect(body).toContain('Cards the extension recognised: 0');
            expect(body).toContain('Video ids the extension could read: 0');

            const all = decodeURIComponent(link.href);
            for (let i = 0; i < 12; i++) {
                expect(all).not.toContain(videoId(i));
            }
            expect(all).not.toMatch(/Secret title|TestChannel|@/);
            expect(all).not.toContain('X11');
        });

        test('is first in the tab order, with a dismiss button', async () => {
            const b = await showBanner();
            expect(document.body.firstElementChild).toBe(b);
            expect(b.getAttribute('role')).toBe('status');
            const close = b.querySelector('button');
            expect(close.getAttribute('type')).toBe('button');
            expect(close.getAttribute('aria-label')).toBe(LAYOUT_WARNING_STRINGS.dismiss);
            close.click();
            expect(banner()).toBeNull();
        });

        test('Escape dismisses it', async () => {
            const b = await showBanner();
            b.querySelector('a').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            expect(banner()).toBeNull();
        });

        test('removeLayoutWarning takes it down', async () => {
            await showBanner();
            removeLayoutWarning();
            expect(banner()).toBeNull();
        });
    });

    test('describeBrowser keeps only the name and major version', () => {
        expect(describeBrowser(CHROME_UA)).toBe('Chrome 131');
        expect(describeBrowser('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe('Firefox 133');
        expect(describeBrowser(CHROME_UA + ' Edg/131.0.2903.70')).toBe('Edge 131');
        expect(describeBrowser(CHROME_UA + ' OPR/115.0.0.0')).toBe('Opera 115');
        expect(describeBrowser('')).toBe('unknown');
    });
});
