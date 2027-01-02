/**
 * Several contexts of one profile: each has its own globals, they share storage, and messages are
 * routed between them as browsers do.
 */

const { createWorld, NO_RECEIVER, PORT_CLOSED, CHANNEL_CLOSED } = require('..');

const FEED_URL = 'https://www.youtube.com/feed/subscriptions';
const FEED = 'subscription-feed-2026.html';
const PREFIX = 'osasoft-better-subscriptions_';

const cardOf = (tab, videoId) => tab.$(`a[href*="${videoId}"]`).closest('ytd-rich-item-renderer');

describe('contexts of one profile', () => {
    test('two tabs, the settings page, the popup and the background live side by side', async () => {
        const world = createWorld();
        world.startBackground();
        const tabA = await world.openTab(FEED_URL, { name: 'tabA', fixture: FEED });
        const tabB = await world.openTab(FEED_URL, { name: 'tabB', fixture: FEED });
        const settings = await world.openSettings();
        const popup = await world.openPopup();
        await world.settle();

        expect(world.contexts.map(context => [context.name, context.kind])).toEqual([
            ['background', 'background'], ['tabA', 'content'], ['tabB', 'content'], ['settings', 'page'], ['popup', 'page'],
        ]);
        // each has its own globals ...
        tabA.eval('hideWatched = "only in tab A"');
        expect(tabB.get('hideWatched')).toBe(true);
        expect(settings.window.Array).not.toBe(tabA.window.Array);
        // ... and they share storage
        popup.api.storage.local.set({ shared: 1 });
        await world.settle();
        expect(await (async () => { const read = tabB.api.storage.local.get('shared'); await world.settle(); return read; })()).toEqual({ shared: 1 });
    });

    test('a video marked in one tab reaches the other tab\'s memory with the change event, not before', async () => {
        const world = createWorld({ background: true });
        const tabA = await world.openTab(FEED_URL, { name: 'tabA', fixture: FEED });
        const tabB = await world.openTab(FEED_URL, { name: 'tabB', fixture: FEED });
        await world.advance(1000);
        const event = world.storage.hold({ stage: 'event', to: 'tabB', area: 'local', key: 'wtestVid_001' });

        tabA.click(cardOf(tabA, 'testVid_001').querySelector('#' + PREFIX + 'mark-watched'));
        await world.advance(1000);
        // stored, synced, and tab A knows; tab B has not heard yet
        expect(world.storage.sync.vw_0).toHaveLength(1);
        expect(tabA.get('watchedVideos')).toHaveProperty('wtestVid_001');
        expect(tabB.get('watchedVideos')).not.toHaveProperty('wtestVid_001');
        expect(cardOf(tabB, 'testVid_001').style.display).toBe('');

        event.release();
        await world.settle();
        expect(tabB.get('watchedVideos')).toHaveProperty('wtestVid_001');
    });
});

describe('messages', () => {
    // a world with listeners that record what reaches them
    async function listening() {
        const world = createWorld();
        const contexts = {
            background: world.startBackground(),
            tabA: await world.openTab('https://www.youtube.com/watch?v=a', { name: 'tabA' }),
            tabB: await world.openTab('https://www.youtube.com/watch?v=b', { name: 'tabB' }),
            page: world.openBlank('page'),
        };
        const received = [];
        for (const context of Object.values(contexts)) {
            context.api.runtime.onMessage.addListener((message, sender) => {
                if (message.probe) {
                    received.push({ to: context.name, message, sender });
                }
            });
        }
        return { world, ...contexts, received };
    }

    test('runtime.sendMessage from a content script reaches the background and extension pages only', async () => {
        const { world, tabA, received } = await listening();

        tabA.api.runtime.sendMessage({ probe: 1 });
        await world.settle();

        expect(received.map(entry => entry.to)).toEqual(['background', 'page']);
        expect(received[0].sender).toEqual({
            id: world.extensionId,
            url: 'https://www.youtube.com/watch?v=a',
            origin: 'https://www.youtube.com',
            frameId: 0,
            tab: { id: 1, index: 0, windowId: 1, active: false, url: 'https://www.youtube.com/watch?v=a', title: 'YouTube' },
        });
    });

    test('runtime.sendMessage from an extension page reaches the other extension contexts, never itself', async () => {
        const { world, page, received } = await listening();

        page.api.runtime.sendMessage({ probe: 1 });
        await world.settle();

        expect(received.map(entry => entry.to)).toEqual(['background']);
        expect(received[0].sender).toEqual({ id: world.extensionId, url: page.url(), origin: 'chrome-extension://' + world.extensionId });
    });

    test('tabs.sendMessage reaches the content script of that tab only', async () => {
        const { world, page, tabB, received } = await listening();

        page.api.tabs.sendMessage(tabB.tabId, { probe: 1 });
        await world.settle();

        expect(received.map(entry => entry.to)).toEqual(['tabB']);
    });

    test('the message is a copy, in the receiver\'s realm', async () => {
        const { world, page, background, received } = await listening();
        const message = { probe: 1, list: [1] };

        page.api.runtime.sendMessage(message);
        message.list.push(2);
        await world.settle();

        expect(received[0].message).toEqual({ probe: 1, list: [1] });
        expect(received[0].message.list).toBeInstanceOf(background.global.Array);
    });

    test('the first response wins, also across listeners', async () => {
        const { world, page, background, tabA } = await listening();
        background.api.runtime.onMessage.addListener((message, sender, sendResponse) => {
            sendResponse('first');
            sendResponse('second');
        });
        background.api.runtime.onMessage.addListener((message, sender, sendResponse) => sendResponse('other listener'));

        const answer = tabA.api.runtime.sendMessage({ question: 1 });
        const viaCallback = jest.fn();
        page.api.runtime.sendMessage({ question: 2 }, viaCallback);
        await world.settle();

        await expect(answer).resolves.toBe('first');
        expect(viaCallback).toHaveBeenCalledWith('first');
        expect(world.messages.map(entry => entry.response)).toEqual(['first', 'first']);
    });

    test('a listener that answers later must return true', async () => {
        const { world, background, tabA } = await listening();
        background.api.runtime.onMessage.addListener((message, sender, sendResponse) => {
            background.global.setTimeout(() => sendResponse('late: ' + message.keepOpen), 50);
            return message.keepOpen;
        });

        const kept = tabA.api.runtime.sendMessage({ keepOpen: true });
        const closed = tabA.api.runtime.sendMessage({ keepOpen: false });
        let keptAnswer = 'not yet';
        kept.then(answer => { keptAnswer = answer; });
        await world.advance(49);
        // the port of the second message closed when its listeners returned
        await expect(closed).resolves.toBeUndefined();
        expect(keptAnswer).toBe('not yet');

        await world.advance(1);
        expect(keptAnswer).toBe('late: true');
    });

    test('an answer sent after a listener returned without `true` loses to a proper one from another context', async () => {
        const { world, background, page, tabA } = await listening();
        // answers too late, without having asked to keep the channel open
        background.api.runtime.onMessage.addListener((message, sender, sendResponse) => {
            Promise.resolve().then(() => sendResponse('invalid'));
        });
        page.api.runtime.onMessage.addListener((message, sender, sendResponse) => sendResponse('valid'));

        const answer = tabA.api.runtime.sendMessage({ question: 1 });
        await world.settle();

        await expect(answer).resolves.toBe('valid');
    });

    test('a receiver that promised an answer and closes fails the call', async () => {
        const { world, background, page, tabA } = await listening();
        page.api.runtime.onMessage.addListener(() => true);
        const outcome = [];

        tabA.api.runtime.sendMessage({ question: 1 }).then(answer => outcome.push(answer), error => outcome.push(error.message));
        await world.settle();
        expect(outcome).toEqual([]);
        expect(world.messages[0].answered).toBe(false);

        page.close();
        await world.settle();
        expect(outcome).toEqual([CHANNEL_CLOSED]);

        // and one that closes before the message reaches it is not waited for
        tabA.api.runtime.sendMessage({ question: 2 }).then(answer => outcome.push(answer), error => outcome.push(error.message));
        background.close();
        await world.settle();
        expect(outcome).toEqual([CHANNEL_CLOSED, NO_RECEIVER]);
    });

    test('nobody listening: the call fails', async () => {
        const world = createWorld();
        const tab = await world.openTab('https://www.youtube.com/watch?v=a');
        const page = world.openBlank('page');
        const errors = [];

        // no background was started
        tab.api.runtime.sendMessage({ a: 1 }).catch(error => errors.push(error.message));
        page.api.tabs.sendMessage(99, { a: 1 }).catch(error => errors.push(error.message));
        page.api.tabs.sendMessage(99, { a: 1 }, () => errors.push('callback: ' + page.api.runtime.lastError.message));
        await world.settle();

        expect(errors).toEqual([NO_RECEIVER, NO_RECEIVER, 'callback: ' + NO_RECEIVER]);
        // the tab's own content scripts took the first one for granted: nothing unhandled is left
        expect(world.errors).toEqual([]);
    });

    test('listeners that don\'t answer: undefined for a promise, an error for a callback', async () => {
        const { world, tabA, page } = await listening();
        const seen = [];

        const promise = tabA.api.runtime.sendMessage({ probe: 1 });
        page.api.runtime.sendMessage({ probe: 1 }, answer => seen.push([answer, page.api.runtime.lastError.message]));
        await world.settle();

        await expect(promise).resolves.toBeUndefined();
        expect(seen).toEqual([[undefined, PORT_CLOSED]]);
    });

    test('a listener answering with a promise is honoured in Firefox, not in Chrome', async () => {
        const answers = {};
        for (const flavour of ['firefox', 'chrome']) {
            const world = createWorld({ flavour });
            const background = world.startBackground();
            background.api.runtime.onMessage.addListener(() => background.global.Promise.resolve('from a promise'));
            const page = world.openBlank('page');

            page.api.runtime.sendMessage({ a: 1 }).then(answer => { answers[flavour] = answer; });
            await world.settle();
        }

        expect(answers).toEqual({ firefox: 'from a promise', chrome: undefined });
    });

    test('Firefox: a receiver that closed can no longer fail the call through its promise', async () => {
        const world = createWorld({ flavour: 'firefox' });
        const sender = world.openBlank('sender');
        const first = world.openBlank('first');
        const second = world.openBlank('second');
        let rejectFirst;
        first.api.runtime.onMessage.addListener(() => new first.window.Promise((resolve, reject) => { rejectFirst = reject; }));
        second.api.runtime.onMessage.addListener((message, from, sendResponse) => {
            second.window.setTimeout(() => sendResponse('from the second'), 10);
            return true;
        });

        const answer = sender.api.runtime.sendMessage({ a: 1 });
        await world.settle();
        first.close();
        rejectFirst(new Error('too late'));
        await world.advance(10);

        await expect(answer).resolves.toBe('from the second');
        // an answered message leaves nothing behind on its receivers
        expect(second.closeHooks).toEqual([]);
    });

    test('tabs.query, tabs.get and world.activate', async () => {
        const world = createWorld();
        const first = await world.openTab('https://www.youtube.com/watch?v=a', { name: 'first' });
        await world.openTab('https://www.youtube.com/watch?v=b', { name: 'second' });
        const page = world.openBlank('page');
        const results = {};

        page.api.tabs.query({ active: true, currentWindow: true }).then(tabs => { results.active = tabs.map(tab => tab.url); });
        await world.settle();
        world.activate(first);
        page.api.tabs.query({ active: true }).then(tabs => { results.afterActivate = tabs.map(tab => tab.id); });
        page.api.tabs.query({}).then(tabs => { results.all = tabs.length; });
        page.api.tabs.get(2).then(tab => { results.second = tab.url; });
        page.api.tabs.get(7).catch(error => { results.missing = error.message; });
        await world.settle();

        expect(results).toEqual({
            active: ['https://www.youtube.com/watch?v=b'], afterActivate: [1], all: 2,
            second: 'https://www.youtube.com/watch?v=b', missing: 'No tab with id: 7.',
        });
    });
});

describe('shipped code on both ends', () => {
    test('the popup shows what the content script of the active tab hides, and switches it', async () => {
        const world = createWorld({ local: { wtestVid_001: Date.UTC(2026, 10, 1), wtestVid_006: Date.UTC(2026, 10, 2) } });
        const other = await world.openTab('https://www.youtube.com/watch?v=testVid_009', { name: 'other' });
        const feed = await world.openTab(FEED_URL, { name: 'feed', fixture: FEED });
        await world.settle();
        expect(cardOf(feed, 'testVid_001').style.display).toBe('none');

        const popup = await world.openPopup();
        await world.settle();

        expect(world.messages.filter(entry => entry.from === 'popup').map(entry => entry.to)).toEqual([['feed']]);
        expect(popup.$('#popup-total').textContent).toMatch(/2$/);
        expect(popup.$$('#popup-counts li').map(row => [row.dataset.reason, row.querySelector('.popup-counts__count').textContent])).toEqual([['watched', '2']]);
        expect(popup.$('#popup-hide-watched').checked).toBe(true);
        expect(popup.$('#popup-stored').textContent).toBe('3');

        // the switch in the popup is the switch on the page
        popup.fill('#popup-hide-watched', false);
        await world.settle();
        expect(cardOf(feed, 'testVid_001').style.display).toBe('');
        expect(feed.get('hideWatched')).toBe(false);
        expect(popup.$('#popup-total').classList.contains('hidden')).toBe(true);
        expect(other.get('hideWatched')).not.toBe(false);
    });

    test('a tab set to German gets its messages from the background script', async () => {
        const settings = { 'settings.ui.language': 'de' };
        const world = createWorld({ local: { settings_cache: settings }, sync: { settings } });
        world.startBackground();
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.settle();

        expect(world.messages[0]).toMatchObject({ from: 'tab1', to: ['background'], message: { action: 'getUiCatalogs', language: 'de' } });
        expect(tab.$('#' + PREFIX + 'hide-watched-toggle-label').textContent).toBe('Gesehene ausblenden');
    });

    test('the same tab without a background falls back to the browser\'s language', async () => {
        const settings = { 'settings.ui.language': 'de' };
        const world = createWorld({ local: { settings_cache: settings }, sync: { settings } });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.settle();

        expect(world.messages[0].error).toBe(NO_RECEIVER);
        expect(tab.$('#' + PREFIX + 'hide-watched-toggle-label').textContent).toBe('Hide watched');
    });
});
