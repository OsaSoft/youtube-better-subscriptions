/**
 * Bugs found in a bug hunt with the page harness (December 2026): a reviewer who had only the
 * harness's README and the shipped code wrote a test for each behaviour suspected to be wrong.
 * The ones that failed for a real reason are here as knownBug() tests, or as plain tests once
 * fixed, with the two hypotheses that turned out wrong as plain tests. See audit-findings.test.js
 * for how knownBug() tests read.
 */

const { createWorld, knownBug } = require('..');
const { syncHistory } = require('./helpers');

const FEED_URL = 'https://www.youtube.com/feed/subscriptions';
const FEED = 'subscription-feed-2026.html';
const STOP_LOADING = '#osasoft-better-subscriptions_stop-loading-older';
const HIDE_SHORTS = 'settings.hide.shorts';
const AUTO_OPEN = 'settings.changelog.auto.open';

const cardOf = (tab, videoId) => tab.$(`a[href*="${videoId}"]`).closest('ytd-rich-item-renderer');
const markWatched = (tab, videoId) => tab.click(cardOf(tab, videoId).querySelector('.subs-btn-mark-watched'));

describe('a storage read that fails', () => {
    knownBug('hunt (b)', 'adding a channel exception keeps the channels already on the list', async () => {
        const world = createWorld({ sync: { channel_exceptions: ['@original'] } });
        const page = await world.openSettings();
        await world.settle();
        expect(page.$('.channel-exceptions__handle').textContent).toBe('@original');

        const read = { area: 'sync', method: 'get', key: 'channel_exceptions' };
        world.storage.fail(read, 'Cannot read exceptions');
        page.fill('#channel-exceptions-input', '@second');
        page.click('#channel-exceptions-add');
        await world.settle();
        expect(world.storage.ops(read).at(-1).error).toBe('Cannot read exceptions');
        return world;
    }, world => {
        expect(world.storage.sync.channel_exceptions).toContain('@original');
    });

    // hunt (c), fixed by the single history writer
    test('export does not hand out an empty backup when the history can\'t be read', async () => {
        const world = createWorld({ local: { wtestVid_001: 10000 } });
        const page = await world.openSettings();
        await world.settle();
        expect(page.$('#local-video-count').textContent).toBe('1');
        const downloads = [];
        page.document.addEventListener('click', event => {
            if (event.target.matches('a[download]')) {
                event.preventDefault();
                downloads.push(decodeURIComponent(event.target.href.split(',')[1]));
            }
        });

        world.storage.fail({ area: 'local', method: 'get', key: null }, 'History unavailable');
        page.click(page.document.getElementById('watched.export'));
        await world.settle();
        world.claimErrors(/Could not read the watch history/, { kind: 'console.error' });
        expect(world.storage.local.wtestVid_001).toBe(10000);
        expect(downloads).toEqual([]);
        expect(page.$('.toast--error').textContent).toContain('History unavailable');
    });

    // hunt (d), fixed by the single history writer
    test('a sync storage that could not be read is not replaced with this device\'s own history later', async () => {
        const saved = 'wtestVid_002:abc';
        const world = createWorld({ sync: { vw_meta: { version: 2 }, vw_0: [saved] }, background: true });
        const read = { area: 'sync', method: 'get', key: null };
        world.storage.fail(read, 'Temporary sync error');
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.advance(1001);
        expect(world.storage.ops(read)[0].error).toBe('Temporary sync error');
        expect(world.storage.sync.vw_0).toEqual([saved]);

        markWatched(tab, 'testVid_001');
        // past the retry of the read that failed
        await world.advance(10000);
        expect(world.storage.local.wtestVid_001).toBeGreaterThan(0);
        // the write's own read of sync storage worked, and the new video reached sync storage
        expect(world.storage.ops(read).at(-1).error).toBeNull();
        expect(syncHistory(world.storage.sync)).toHaveProperty('wtestVid_001');
        // in whichever batch
        expect(Object.keys(syncHistory(world.storage.sync))).toContain('wtestVid_002');
    });

    // hunt (e), fixed by the single history writer
    test('the popup says the history is unavailable, not "0" and "In sync"', async () => {
        const world = createWorld({ local: { wtestVid_001: 10000 } });
        await world.openTab('https://www.youtube.com/results?search_query=test');
        await world.settle();
        const read = { area: 'local', method: 'get', key: null };
        world.storage.fail(read, 'Cannot read local history');
        const popup = await world.openPopup();
        await world.settle();
        expect(world.storage.ops(read).at(-1).error).toBe('Cannot read local history');
        world.claimErrors(/Cannot read local history/, { context: 'popup', kind: 'console.error' });
        expect([popup.$('#popup-stored').textContent, popup.$('#popup-sync').textContent]).toEqual(['Unavailable', 'Unavailable']);
    });

    test('Force Pull leaves the previous history intact when the replacement write fails', async () => {
        const world = createWorld({
            local: { wtestVid_001: 10000 },
            sync: { vw_meta: { version: 2 }, vw_0: ['wtestVid_002:abc'] },
            background: true,
        });
        const page = await world.openSettings();
        await world.settle();
        expect(page.$('#sync-video-count').textContent).toBe('1');

        world.storage.fail({ area: 'local', method: 'set', key: 'wtestVid_002' }, 'Disk full');
        page.click('#force-pull');
        await world.settle();

        expect(page.$('#sync-result').textContent).toContain('Disk full');
        expect(world.storage.local).not.toHaveProperty('wtestVid_002');
        expect(world.storage.local.wtestVid_001).toBe(10000);
    });
});

describe('several contexts', () => {
    // hunt (f), fixed by the single history writer
    test('a video Clear Oldest removed stays removed when an open tab marks another one', async () => {
        // the older video is on this device only, as the oldest are once the sync quota is full
        const world = createWorld({
            local: { wtestVid_001: 10000, wtestVid_002: 20000 },
            sync: { vw_meta: { version: 2 }, vw_0: ['wtestVid_002:k'] },
        });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        const page = await world.openSettings();
        world.startBackground();
        await world.settle();
        expect(tab.get('watchedVideos')).toHaveProperty('wtestVid_001');

        page.fill('#clear-oldest-count', '1');
        page.click('#clear-oldest');
        await world.settle();
        expect(page.$('#sync-result').className).toContain('success');
        expect(world.storage.local).not.toHaveProperty('wtestVid_001');
        expect(world.storage.sync.vw_0).toEqual(['wtestVid_002:k']);

        markWatched(tab, 'testVid_004');
        await world.advance(5000);
        expect(world.storage.sync.vw_0).toContainEqual(expect.stringMatching(/^wtestVid_004:/));
        expect({ sync: world.storage.sync.vw_0.filter(entry => entry.startsWith('wtestVid_001')), local: 'wtestVid_001' in world.storage.local })
            .toEqual({ sync: [], local: false });
    });

    // hunt (g), fixed: both pages save under one lock
    test('the changelog page\'s switch keeps a setting saved on the settings page meanwhile', async () => {
        const world = createWorld({ sync: { settings: { [AUTO_OPEN]: true, [HIDE_SHORTS]: false } } });
        const page = await world.openSettings();
        const changelog = await world.openPage('pages/changelog.html', { name: 'changelog' });
        await world.settle();
        expect(changelog.$('#changelog-auto-open').checked).toBe(true);

        // the changelog page has read the settings and is about to write them back
        const read = { context: 'changelog', area: 'local', method: 'get', key: 'settings_cache' };
        const answer = world.storage.hold({ ...read, stage: 'answer' });
        changelog.click('#changelog-auto-open');
        await world.settle();
        expect(answer.held).toHaveLength(1);
        page.fill(page.document.getElementById(HIDE_SHORTS), true);
        page.click('#settings-save');
        await world.settle();

        answer.release();
        await world.settle();
        expect(world.storage.sync.settings[AUTO_OPEN]).toBe(false);
        expect(world.storage.sync.settings[HIDE_SHORTS]).toBe(true);
    });

    test('a settings change builds nothing on another YouTube site with the feed\'s path', async () => {
        const world = createWorld({ sync: { settings: { [HIDE_SHORTS]: false } } });
        const tab = await world.openTab('https://music.youtube.com/feed/subscriptions', { fixture: FEED });
        await world.settle();
        world.storage.remoteChange({ set: { settings: { [HIDE_SHORTS]: true } } });
        await world.settle();
        expect(tab.get('settings')[HIDE_SHORTS]).toBe(true);
        expect(tab.$$('[id^="osasoft-better-subscriptions_"], .osasoft-better-subscriptions_settings-updated-banner')).toHaveLength(0);
    });

    // hunt (h), fixed
    test('settings that arrive from sync after the feed started are applied, as the banner says', async () => {
        const world = createWorld({
            local: { settings_cache: { [HIDE_SHORTS]: false } },
            sync: { settings: { [HIDE_SHORTS]: true } },
        });
        const answer = world.storage.hold({ area: 'sync', method: 'get', key: 'settings', stage: 'answer' });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.settle();
        const short = tab.$('a[href="/shorts/testVid_004"]').closest('ytd-rich-item-renderer');
        expect(short.querySelector('.subs-btn-mark-watched')).not.toBeNull();
        expect(short.style.display).toBe('');

        answer.release();
        await world.settle();
        expect(world.storage.local.settings_cache[HIDE_SHORTS]).toBe(true);
        expect(tab.$('.osasoft-better-subscriptions_settings-updated-banner').textContent).toContain('Settings synced and applied');
        // two scans later
        await world.advance(6001);
        // the card as it is in the page now
        const now = tab.$('a[href="/shorts/testVid_004"]').closest('ytd-rich-item-renderer');
        expect({ display: now.style.display, reason: now.dataset.ybsHiddenReason }).toEqual({ display: 'none', reason: 'shorts' });
    });

    knownBug('hunt (i)', 'the Stop loading button restored after an abandoned navigation shows what another tab set meanwhile', async () => {
        const world = createWorld();
        const first = await world.openTab(FEED_URL, { name: 'first', fixture: FEED });
        const second = await world.openTab(FEED_URL, { name: 'second', fixture: FEED });
        await world.settle();
        expect(first.$(STOP_LOADING).dataset.state).toBe('loading');

        // YouTube starts a navigation that never finishes
        first.document.dispatchEvent(new first.window.Event('yt-navigate-start'));
        expect(first.$(STOP_LOADING)).toBeNull();
        second.click(STOP_LOADING);
        await world.advance(5001);
        expect(world.storage.local.subs_stop_loading_older).toBe(true);
        expect(second.$(STOP_LOADING).dataset.state).toBe('stopped');
        expect(first.$(STOP_LOADING)).not.toBeNull();
        return first;
    }, first => {
        expect(first.$(STOP_LOADING).dataset.state).toBe('stopped');
    });

    test('a feed left alone gets the Stop loading button (the control for hunt (j))', async () => {
        const world = createWorld();
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.advance(6001);

        expect(tab.get('settings')['settings.stop.loading.button.style']).toBe('icon-text');
        expect(tab.$(STOP_LOADING)).not.toBeNull();
    });

    knownBug('hunt (j)', 'a navigation abandoned while the feed still loads its history leaves the feed with its controls', async () => {
        const world = createWorld();
        const answer = world.storage.hold({ area: 'local', method: 'get', key: null, stage: 'answer' });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.settle();
        expect(answer.held).toHaveLength(1);
        expect(tab.$(STOP_LOADING)).toBeNull();

        tab.document.dispatchEvent(new tab.window.Event('yt-navigate-start'));
        answer.release();
        // past the 5 s after which the extension takes the navigation for abandoned
        await world.advance(6001);
        expect(tab.url()).toBe(FEED_URL);
        expect(tab.$('.subs-btn-mark-watched')).not.toBeNull();
        expect(tab.get('settings')['settings.stop.loading.button.style']).toBe('icon-text');
        return tab;
    }, tab => {
        expect(tab.$(STOP_LOADING)).not.toBeNull();
    });
});

describe('the popup and the diagnostics', () => {
    // hunt (k), fixed by the single history writer
    test('the popup tells history that differs from sync storage from history that is in sync', async () => {
        const world = createWorld({
            local: { wtestVid_001: 10000 },
            sync: { settings: { 'settings.hide.watched.default': false }, vw_meta: { version: 2 }, vw_0: ['wtestVid_001:a'] },
        });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.settle();
        tab.click(cardOf(tab, 'testVid_001').querySelector('.subs-btn-mark-unwatched'));
        // no background is running: the "unwatched" is stored here and not yet in sync storage
        await world.advance(400);
        const popup = await world.openPopup();
        await world.settle();
        expect(world.storage.local.ntestVid_001).toBeGreaterThan(10000);
        expect(world.storage.sync.vw_0).toEqual(['wtestVid_001:a']);
        // the diagnostics have run
        expect(popup.$('#popup-stored').textContent).toBe('0');
        expect(popup.$('#popup-sync').textContent).not.toBe('');
        // whatever it says, not that all is in sync
        expect(popup.$('#popup-sync').textContent).not.toBe(popup.get('POPUP_STRINGS').inSync);
    });

    knownBug('hunt (l)', 'the popup knows a stored video on its watch page when auto-store is off', async () => {
        const world = createWorld({
            local: { wtestVid_001: 10000 },
            sync: { settings: { 'settings.hide.watched.auto.store': false } },
        });
        await world.openTab('https://www.youtube.com/watch?v=testVid_001');
        await world.advance(3001);
        const popup = await world.openPopup();
        await world.settle();
        expect(world.storage.local.wtestVid_001).toBe(10000);
        expect(popup.$('#popup-stored').textContent).toBe('1');
        // the tab's content script answered the popup, for a watch page
        const status = world.messages.filter(entry => entry.from === 'popup' && entry.answered && !entry.error).at(-1);
        expect(status.to).toEqual(['tab1']);
        expect(status.response.pageKind).toBe('watch');
        return status.response;
    }, status => {
        expect(status.recordsWatched).toBe(true);
    });

    knownBug('hunt (m)', 'the settings page\'s storage meter counts bytes as the quota does', async () => {
        const world = createWorld({ sync: { settings: { 'settings.hide.title.patterns': '猫'.repeat(300) } } });
        const page = await world.openSettings();
        await world.settle();
        expect(page.document.getElementById('settings.hide.title.patterns').value).toHaveLength(300);
        const bytes = world.storage.bytesInUse('sync');
        expect(bytes).toBeGreaterThan(900);
        return { page, bytes };
    }, ({ page, bytes }) => {
        expect(page.$('#sync-storage-usage').textContent).toBe((bytes / 1024).toFixed(1) + ' KB / 100 KB');
    });

    // hunt (n), fixed by the single history writer
    test('Force Sync\'s confirmation stays to be read', async () => {
        const world = createWorld({ local: { wtestVid_001: 10000 } });
        const page = await world.openSettings();
        world.startBackground();
        await world.settle();
        expect(page.$('#sync-video-count').textContent).toBe('0');
        const result = page.$('#sync-result');
        let succeeded = 0;
        new page.window.MutationObserver(() => {
            succeeded += result.className.includes('sync-result--success') && result.textContent !== '' ? 1 : 0;
        }).observe(result, { attributes: true, childList: true, characterData: true, subtree: true });

        page.click('#force-sync');
        await world.settle();
        expect(world.storage.sync.vw_0).toEqual(['wtestVid_001:a']);
        expect(page.$('#sync-video-count').textContent).toBe('1');
        // it did say so
        expect(succeeded).toBeGreaterThan(0);
        // and still does
        expect({ success: result.className.includes('sync-result--success'), empty: result.textContent === '' }).toEqual({ success: true, empty: false });
    });
});

describe('which video a page or a card is', () => {
    // hunt (o), fixed by #328
    test('a channel\'s Shorts tab is not stored as a watched video', async () => {
        const world = createWorld();
        const tab = await world.openTab('https://www.youtube.com/shorts/testVid_001');
        await world.advance(1001);
        expect(world.storage.local.wtestVid_001).toBeGreaterThan(0);

        tab.navigate('https://www.youtube.com/@TestChannel_A/shorts', { body: '' });
        await world.advance(1101);
        expect(tab.window.location.pathname).toBe('/@TestChannel_A/shorts');
        expect(world.storage.local.wtestVid_001).toBeGreaterThan(0);

        // no "watched" for anything but the Short that was played
        expect(Object.keys(world.storage.local).filter(key => /^[wn]/.test(key) && key !== 'wtestVid_001' && key !== 'vw_last_cleared')).toEqual([]);
    });

    // hunt (p), fixed by #328
    test('a Short whose link carries a query string is stored under its video id', async () => {
        const world = createWorld();
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.advance(1001);
        const short = tab.$('a[href="/shorts/testVid_004"]').closest('ytd-rich-item-renderer');
        for (const link of short.querySelectorAll('a[href="/shorts/testVid_004"]')) {
            link.href = '/shorts/testVid_004?feature=share';
        }
        await world.advance(3001);
        expect(short.querySelector('a').search).toBe('?feature=share');

        tab.click(short.querySelector('.subs-btn-mark-watched'));
        await world.advance(1001);
        expect(short.dataset.ybsHiddenReason).toBe('watched');
        // the click stored something for this card
        expect(Object.keys(world.storage.local).filter(key => key.includes('testVid_004'))).toHaveLength(1);

        expect(Object.keys(world.storage.local).filter(key => key.includes('testVid_004'))).toEqual(['wtestVid_004']);
    });

    test('going from one watch page to another stores both videos (Firefox)', async () => {
        const world = createWorld({ flavour: 'firefox', background: true });
        const tab = await world.openTab('https://www.youtube.com/watch?v=testVid_001');
        await world.advance(5000);
        expect(world.storage.sync.vw_0).toHaveLength(1);

        tab.navigate('https://www.youtube.com/watch?v=testVid_002', { body: '' });
        await world.advance(5000);

        expect(tab.window.location.search).toBe('?v=testVid_002');
        expect(world.storage.local.wtestVid_002).toBeGreaterThan(world.storage.local.wtestVid_001);
        expect(world.storage.sync.vw_0).toHaveLength(2);
    });
});
