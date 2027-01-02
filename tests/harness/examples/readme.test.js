/**
 * The example at the top of ../README.md, kept here so it stays true.
 */

const { createWorld } = require('..');

test('a video marked in one tab is hidden in the other after the sync', async () => {
    const world = createWorld({ background: true });
    const tabA = await world.openTab('https://www.youtube.com/feed/subscriptions', { name: 'tabA', fixture: 'subscription-feed-2026.html' });
    const tabB = await world.openTab('https://www.youtube.com/feed/subscriptions', { name: 'tabB', fixture: 'subscription-feed-2026.html' });
    await world.advance(1000);

    tabA.click(tabA.$('a[href*="testVid_001"]').closest('ytd-rich-item-renderer').querySelector('#osasoft-better-subscriptions_mark-watched'));
    await world.advance(1000);                      // the writer in the background syncs it

    expect(world.storage.sync.vw_0).toHaveLength(1);
    expect(tabB.get('watchedVideos')).toHaveProperty('wtestVid_001');
    await world.advance(3000);                      // tab B's next scan of the feed
    expect(tabB.$('a[href*="testVid_001"]').closest('ytd-rich-item-renderer').style.display).toBe('none');
});
