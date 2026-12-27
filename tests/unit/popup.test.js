/**
 * Tests for the toolbar popup (pages/popup, #308): what it shows for the content script's answer
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '../..');

function loadPopup() {
    const context = { console, document, window, URLSearchParams, Promise, String, Number, Object, Boolean,
        Intl, browser: global.browser, logError: jest.fn() };
    vm.createContext(context);
    for (const file of ['util.js', 'pages/popup/strings.js', 'pages/popup/popup.js']) {
        vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
    }
    return context;
}

describe('toolbar popup', () => {
    let popup;

    beforeEach(() => {
        popup = loadPopup();
    });

    describe('buildPageView', () => {
        test('a tab that is not YouTube says so, with no counts or switch', () => {
            const view = popup.buildPageView(null, false);
            expect(view.message).toContain('works on YouTube');
            expect(view.rows).toEqual([]);
            expect(view.total).toBeNull();
            expect(view.showSwitch).toBe(false);
        });

        test('a YouTube tab whose content script does not answer asks for a reload', () => {
            expect(popup.buildPageView(null, true).message).toContain('Reload');
        });

        test('a filtered feed lists the reasons that hide something, in rule order, with their counts', () => {
            const view = popup.buildPageView({
                pageKind: 'feed', feedPage: 'subscriptions', hideWatched: true, total: 9,
                counts: { 'title-pattern': 1, watched: 5, shorts: 2, 'duration-longer': 1, live: 0 },
                durationMinutes: { shorter: null, longer: 30 },
            }, true);

            expect(view.message).toBeNull();
            expect(view.rows.map(r => [r.label, r.count])).toEqual([
                ['Watched', 5], ['Shorts', 2], ['Longer than 30 min', 1], ['Title patterns', 1],
            ]);
            expect(view.total).toBe(9);
            expect(view.showSwitch).toBe(true);
            expect(view.hideWatched).toBe(true);
        });

        test('a filtered feed with nothing hidden says so and keeps the switch', () => {
            const view = popup.buildPageView({ pageKind: 'feed', hideWatched: false, counts: {}, total: 0 }, true);
            expect(view.message).toBe('Nothing hidden on this page right now.');
            expect(view.rows).toEqual([]);
            expect(view.showSwitch).toBe(true);
            expect(view.hideWatched).toBe(false);
        });

        test('pages that are not filtered explain why, without counts', () => {
            const home = popup.buildPageView({ pageKind: 'inactive', feedPage: 'home' }, true);
            expect(home.message).toContain('home page is turned off');
            expect(home.showSwitch).toBe(false);
            expect(home.total).toBeNull();

            expect(popup.buildPageView({ pageKind: 'inactive', feedPage: null }, true).message)
                .toContain('Not filtering videos here');
            expect(popup.buildPageView({ pageKind: 'watch', recordsWatched: true }, true).message)
                .toContain('recorded as watched');
            expect(popup.buildPageView({ pageKind: 'short', recordsWatched: false }, true).message)
                .toBe('Nothing is hidden on Shorts pages.');
            expect(popup.buildPageView({ pageKind: 'loading' }, true).message).toContain('loading');
            expect(popup.buildPageView({ pageKind: 'error' }, true).message).toContain('reloading');
        });
    });

    test('renders the counts, the total and the switch', () => {
        const html = fs.readFileSync(path.join(root, 'pages/popup/popup.html'), 'utf8');
        document.body.innerHTML = html.slice(html.indexOf('<body'), html.indexOf('</body>'));
        popup.fillPopupTexts();

        popup.renderPageView(popup.buildPageView({
            pageKind: 'feed', hideWatched: true, total: 3, counts: { watched: 2, shorts: 1 },
        }, true));
        const rows = [...document.querySelectorAll('#popup-counts li')].map(li => li.textContent);
        expect(rows).toEqual(['Watched2', 'Shorts1']);
        expect(document.getElementById('popup-total').textContent).toBe('Total hidden: 3');
        expect(document.getElementById('popup-hidden-heading').textContent).toBe('Hidden on this page');
        expect(document.getElementById('popup-message').classList.contains('hidden')).toBe(true);
        expect(document.getElementById('popup-hide-watched-row').classList.contains('hidden')).toBe(false);
        expect(document.getElementById('popup-hide-watched').checked).toBe(true);

        popup.renderPageView(popup.buildPageView(null, false));
        expect(document.querySelectorAll('#popup-counts li').length).toBe(0);
        expect(document.getElementById('popup-counts').classList.contains('hidden')).toBe(true);
        expect(document.getElementById('popup-total').classList.contains('hidden')).toBe(true);
        expect(document.getElementById('popup-hide-watched-row').classList.contains('hidden')).toBe(true);
        expect(document.getElementById('popup-message').textContent).toContain('works on YouTube');
        expect(document.querySelector('.popup-header__title').textContent).toBe('Better Subscriptions');
    });

    test('buildSyncText', () => {
        expect(popup.buildSyncText({ notSynced: 0, quotaFull: true })).toBe('In sync');
        expect(popup.buildSyncText({ notSynced: 12, quotaFull: false })).toBe('12 not synced yet');
        expect(popup.buildSyncText({ notSynced: 12, quotaFull: true })).toBe('12 not synced: storage full');
    });

    test('isYouTubeUrl', () => {
        expect(popup.isYouTubeUrl('https://www.youtube.com/feed/subscriptions')).toBe(true);
        expect(popup.isYouTubeUrl('https://m.youtube.com/')).toBe(true);
        expect(popup.isYouTubeUrl('https://youtube.com')).toBe(true);
        // the content script runs there and answers "inactive": the popup asks it
        expect(popup.isYouTubeUrl('https://music.youtube.com/watch?v=AAAAAAAAAAA')).toBe(true);
        expect(popup.isYouTubeUrl('https://studio.youtube.com/')).toBe(true);
        expect(popup.isYouTubeUrl('https://notyoutube.com/')).toBe(false);
        expect(popup.isYouTubeUrl('https://www.youtube.com.evil.example/')).toBe(false);
        expect(popup.isYouTubeUrl(undefined)).toBe(false);
    });

    test('every string the page asks for exists', () => {
        const html = fs.readFileSync(path.join(root, 'pages/popup/popup.html'), 'utf8');
        const strings = vm.runInContext('POPUP_STRINGS', popup);
        const keys = [...html.matchAll(/data-text="([^"]+)"/g)].map(m => m[1]);
        expect(keys.length).toBeGreaterThan(0);
        for (const key of keys) {
            expect(typeof strings[key]).toBe('string');
        }
    });
});
