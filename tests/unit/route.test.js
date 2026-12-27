/**
 * route.js: the one parser of pages and video ids. tests/setup.js loads it and exposes parseRoute,
 * parseCardLink and isFeedKindTurnedOn globally.
 */

const ID = 'AAAAAAAAAAA';
const OTHER_ID = 'B-b_B0bBbBb';

describe('parseRoute', () => {
    describe('page kinds (anchored, a trailing slash doesn\'t matter)', () => {
        test.each([
            ['https://www.youtube.com/', 'home', null, null],
            ['https://www.youtube.com', 'home', null, null],
            ['https://www.youtube.com/?app=desktop', 'home', null, null],
            ['https://www.youtube.com/feed/subscriptions', 'subscriptions', null, null],
            ['https://www.youtube.com/feed/subscriptions/', 'subscriptions', null, null],
            ['https://www.youtube.com/watch?v=' + ID, 'video', ID, null],
            ['https://www.youtube.com/watch?list=LL&v=' + ID + '&index=3&pp=x&t=30s', 'video', ID, 'LL'],
            ['https://www.youtube.com/shorts/' + ID, 'short', ID, null],
            ['https://www.youtube.com/shorts/' + ID + '/?feature=share', 'short', ID, null],
            ['https://www.youtube.com/@name/videos', 'channel', null, null],
            ['https://www.youtube.com/@name/streams/', 'channel', null, null],
            ['https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv/videos', 'channel', null, null],
            ['https://www.youtube.com/c/name/videos?view=0&sort=p', 'channel', null, null],
            ['https://www.youtube.com/user/name/streams', 'channel', null, null],
            ['https://www.youtube.com/playlist?list=PLabc', 'playlist', null, 'PLabc'],
            ['https://www.youtube.com/playlist?list=WL', 'playlist', null, 'WL'],
            ['https://www.youtube.com/playlist?list=LL', 'playlist', null, 'LL'],
            ['https://youtube.com/watch?v=' + ID, 'video', ID, null],
            ['https://m.youtube.com/shorts/' + ID, 'short', ID, null],
            ['https://m.youtube.com/feed/subscriptions', 'subscriptions', null, null],
        ])('%s is %s', (url, kind, videoId, listId) => {
            expect(parseRoute(url)).toEqual(expect.objectContaining({ supported: true, kind, videoId, listId }));
        });

        test.each([
            '/@name/shorts',
            '/@name/featured',
            '/@name',
            '/@videos',
            '/@/videos',
            '/@name/videos/extra',
            '/channel/videos',
            '/feed/subscriptions/shorts',
            // one trailing slash doesn't matter, more than one isn't the page
            '/feed/subscriptions//',
            '/watch///?v=' + ID,
            '/feed/history',
            '/feed/channels',
            '/shorts',
            '/shorts/',
            '/shortsomething',
            '/shorts/' + ID + '/extra',
            '/shorts/tooShort',
            '/shorts/' + ID + 'X',
            '/results?search_query=/videos',
            '/results?search_query=%2Fshorts%2F' + ID,
            '/watch',
            '/watch?v=',
            '/watch?v=tooShort',
            '/watch?v=' + ID + 'X',
            '/watch?list=LL',
            '/watchlater',
            '/playlist',
            '/playlist?list=',
            '/playlists',
            '/videos',
            '/streams',
        ])('%s is other, with no video', path => {
            expect(parseRoute('https://www.youtube.com' + path)).toEqual(expect.objectContaining({
                supported: true, kind: 'other', videoId: null, listId: null,
            }));
        });
    });

    describe('hosts', () => {
        test.each([
            'https://music.youtube.com/watch?v=' + ID,
            'https://music.youtube.com/',
            'https://music.youtube.com/playlist?list=PLabc',
            'https://studio.youtube.com/channel/UCabcdefghijklmnopqrstuv/videos',
            'https://tv.youtube.com/feed/subscriptions',
            'https://accounts.youtube.com/shorts/' + ID,
            'https://consent.youtube.com/',
            'https://anything.youtube.com/watch?v=' + ID,
            'https://www.youtube.com.example.org/watch?v=' + ID,
            'https://example.org/watch?v=' + ID,
            'ftp://www.youtube.com/watch?v=' + ID,
        ])('%s is unsupported: other, with no video, list or feed', url => {
            expect(parseRoute(url)).toEqual(expect.objectContaining({
                supported: false, kind: 'other', videoId: null, listId: null,
            }));
        });

        test('relative URLs are read against www.youtube.com, or the base given', () => {
            expect(parseRoute('/watch?v=' + ID)).toEqual(expect.objectContaining({ supported: true, kind: 'video', videoId: ID }));
            expect(parseRoute('/watch?v=' + ID, 'https://music.youtube.com/')).toEqual(expect.objectContaining({ supported: false, kind: 'other' }));
        });

        test('a malformed URL is other and doesn\'t throw', () => {
            expect(parseRoute('http://[')).toEqual(expect.objectContaining({ supported: false, kind: 'other', videoId: null }));
            expect(parseRoute(null, 'not a base')).toEqual(expect.objectContaining({ supported: false, kind: 'other' }));
        });
    });

    describe('identity (key)', () => {
        const key = path => parseRoute('https://www.youtube.com' + path).key;

        test('timestamps, hashes, a video\'s playlist, playnext, pp and sort parameters don\'t change it', () => {
            expect(key('/watch?v=' + ID)).toBe(key('/watch?v=' + ID + '&t=30s'));
            expect(key('/watch?v=' + ID)).toBe(key('/watch?list=PLabc&index=2&v=' + ID + '&playnext=1&pp=x#comments'));
            expect(key('/@name/videos')).toBe(key('/@name/videos?view=0&sort=p'));
            expect(key('/playlist?list=PLabc')).toBe(key('/playlist?list=PLabc&pp=x'));
            expect(key('/feed/subscriptions')).toBe(key('/feed/subscriptions/'));
        });

        test('another video, list, channel tab or kind changes it', () => {
            expect(key('/watch?v=' + ID)).not.toBe(key('/watch?v=' + OTHER_ID));
            expect(key('/watch?v=' + ID)).not.toBe(key('/shorts/' + ID));
            expect(key('/playlist?list=PLabc')).not.toBe(key('/playlist?list=PLdef'));
            expect(key('/@name/videos')).not.toBe(key('/@name/streams'));
            expect(key('/@name/videos')).not.toBe(key('/@other/videos'));
            expect(key('/feed/history')).not.toBe(key('/feed/library'));
        });
    });
});

describe('parseCardLink', () => {
    test.each([
        ['/watch?v=' + ID, ID, false],
        ['/watch?v=' + ID + '&pp=shorts', ID, false],
        ['/watch?list=LL&v=' + ID, ID, false],
        ['/watch?list=PLabc&index=4&pp=x&t=12s&v=' + ID, ID, false],
        ['https://www.youtube.com/watch?v=' + ID, ID, false],
        ['https://m.youtube.com/watch?v=' + ID, ID, false],
        ['/watch?v=shortsAAAA1', 'shortsAAAA1', false],
        ['/shorts/' + ID, ID, true],
        ['/shorts/' + ID + '?feature=share', ID, true],
    ])('%s names %s (Short: %s)', (href, videoId, isShort) => {
        expect(parseCardLink(href)).toEqual({ videoId, isShort, isMix: false, isAd: false });
    });

    test.each([
        '/playlist?list=PLabcdefghi',
        '/@channelname',
        '/channel/UCabcdefghijklmnopqrstuv',
        '/watch?v=tooShort',
        '/watch?v=' + ID + 'X',
        '/watch',
        '/shorts/tooShort',
        '/results?search_query=watch?v=' + ID,
        'https://music.youtube.com/watch?v=' + ID,
        'https://www.googleadservices.com/pagead/aclk?sa=L&ai=x&video_id=' + ID,
        'https://example.org/watch?v=' + ID,
        'http://[',
        '',
    ])('%s names no video', href => {
        expect(parseCardLink(href)).toEqual({ videoId: null, isShort: false, isMix: false, isAd: false });
    });

    test('an ad (no link, or one through adurl) is a Short with no video, whatever its URL carries', () => {
        const ad = { videoId: null, isShort: true, isMix: false, isAd: true };
        expect(parseCardLink(null)).toEqual(ad);
        expect(parseCardLink(undefined)).toEqual(ad);
        expect(parseCardLink('/watch?v=' + ID + '&adurl=https://example.org')).toEqual(ad);
        expect(parseCardLink('https://www.googleadservices.com/pagead/aclk?adurl=/shorts/' + ID)).toEqual(ad);
    });

    test('a mix is a link with start_radio=1, with the video from v', () => {
        expect(parseCardLink('/watch?v=' + ID + '&list=RD' + ID + '&start_radio=1'))
            .toEqual({ videoId: ID, isShort: false, isMix: true, isAd: false });
    });
});

describe('isFeedKindTurnedOn', () => {
    const settings = {
        'settings.hide.watched.support.home': true,
        'settings.hide.watched.support.channel': false,
        'settings.hide.watched.support.playlist': true,
    };

    test('the subscriptions feed always, home, channel and playlist by their setting, nothing else', () => {
        expect(isFeedKindTurnedOn('subscriptions', {})).toBe(true);
        expect(isFeedKindTurnedOn('home', settings)).toBe(true);
        expect(isFeedKindTurnedOn('channel', settings)).toBe(false);
        expect(isFeedKindTurnedOn('playlist', settings)).toBe(true);
        for (const kind of ['video', 'short', 'other', undefined]) {
            expect(isFeedKindTurnedOn(kind, { ...settings, 'settings.hide.watched.support.channel': true })).toBe(false);
        }
    });
});
