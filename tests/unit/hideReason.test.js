/**
 * Tests for Video.hideReason() (#308): which rule hides a card, for the toolbar popup's counts. It
 * must agree with the boolean shouldHide() had before it was derived from hideReason().
 */

const vm = require('vm');
const { loadUtil, loadSubscriptionsVideo } = require('../helpers/load-source');

const CARDS = {
    plain: { href: '/watch?v=plain000001', badge: '<div class="ytBadgeShapeText">3:45</div>' },
    long: { href: '/watch?v=long0000001', badge: '<div class="ytBadgeShapeText">1:02:03</div>' },
    short: { href: '/shorts/short000001', badge: '' },
    premiere: { href: '/watch?v=premiere001', badge: '' },
    live: { href: '/watch?v=live0000001', badge: '<div class="ytBadgeShapeThumbnailLive">LIVE</div>' },
    members: { href: '/watch?v=members0001', badge: '<div class="ytBadgeShapeCommerce">Members only</div><div class="ytBadgeShapeText">10:00</div>' },
    collab: { href: '/watch?v=collab00001', badge: '<div class="ytBadgeShapeText">3:45</div>', extra: '<yt-avatar-stack-view-model></yt-avatar-stack-view-model>' },
    mix: { href: '/watch?v=mix00000001&list=RDmix00000001&start_radio=1', badge: '' },
};

// The flags the rules read, toggled in every combination
const FLAGS = ['hideWatched', 'stored', 'hideShorts', 'shorter', 'longer', 'title', 'hideCollabsUnsubscribed',
    'subsPage', 'hidePremieres', 'hideLives', 'hideMembersOnly', 'exempt'];

// shouldHide() as it was before #308, evaluated in the scripts' context
const OLD_SHOULD_HIDE = `(function (v) {
    let seconds = (v.isShort || v.isLivestream || v.isPremiere) ? null : parseDurationSeconds(v.videoDuration);
    let shorter = durationFilterMinutes("settings.hide.duration.shorter", "settings.hide.duration.shorter.minutes");
    let longer = durationFilterMinutes("settings.hide.duration.longer", "settings.hide.duration.longer.minutes");
    let byDuration = seconds !== null && ((shorter !== null && seconds < shorter * 60) || (longer !== null && seconds > longer * 60));
    return Boolean(
            v.hidesAsWatched() ||
            (hideShorts && v.isShort) ||
            byDuration ||
            v.hidesByTitle() ||
            (hideCollabsUnsubscribed && v.isCollaboration && isSubscriptionsPage() && !isSubscribedToChannel(getPosterChannelId(v))) ||
            (((hidePremieres && v.isPremiere) || (hideLives && v.isLivestream) || (hideMembersOnly && v.isMembersOnly)) && !v.isFromExemptChannel())
    );
})`;

describe('Video.hideReason()', () => {
    let context;
    let state;

    function makeCard(card) {
        document.body.innerHTML = `
            <div id="container">
                <h3 title="Card ${card.href}"><a href="${card.href}">Card</a></h3>
                ${card.badge}
                ${card.extra || ''}
            </div>`;
        context.__div = document.getElementById('container');
        return vm.runInContext('new Video(__div)', context);
    }

    function apply(flags) {
        context.hideWatched = flags.hideWatched;
        context.hideShorts = flags.hideShorts;
        context.hidePremieres = flags.hidePremieres;
        context.hideLives = flags.hideLives;
        context.hideMembersOnly = flags.hideMembersOnly;
        context.hideCollabsUnsubscribed = flags.hideCollabsUnsubscribed;
        state.subsPage = flags.subsPage;
        state.exempt = flags.exempt;
        context.settings = {
            'settings.hide.duration.shorter': flags.shorter,
            'settings.hide.duration.shorter.minutes': 5,
            'settings.hide.duration.longer': flags.longer,
            'settings.hide.duration.longer.minutes': 30,
            'settings.hide.title.patterns': flags.title ? 'card' : '',
        };
    }

    beforeEach(() => {
        loadUtil();
        global.HIDDEN_CLASS = PREFIX + 'hidden';
        global.METADATA_LINE = PREFIX + 'metadata-line';
        global.MARK_WATCHED_BTN = PREFIX + 'mark-watched';
        global.MARK_UNWATCHED_BTN = PREFIX + 'mark-unwatched';
        global.watchedVideos = {};
        global.hidden = [];
        global.settings = {};
        state = { subsPage: true, exempt: false };
        global.isSubscriptionsPage = () => state.subsPage;
        global.isSubscribedToChannel = () => false;
        context = loadSubscriptionsVideo();
        // a channel page whose channel is (or isn't) on the exception list
        context.hasChannelExceptions = () => true;
        context.getCurrentChannel = () => ({ id: 'UCchannel', handle: null });
        context.isChannelExempt = () => state.exempt;
        context.__oldShouldHide = vm.runInContext(OLD_SHOULD_HIDE, context);
    });

    test('agrees with the old shouldHide() for every card and every combination of rules', () => {
        let checked = 0;
        let hiddenSeen = new Set();
        for (const [name, card] of Object.entries(CARDS)) {
            const video = makeCard(card);
            for (let mask = 0; mask < (1 << FLAGS.length); mask++) {
                const flags = {};
                FLAGS.forEach((flag, i) => { flags[flag] = Boolean(mask & (1 << i)); });
                apply(flags);
                video.isStored = flags.stored;

                const reason = video.hideReason();
                const expected = context.__oldShouldHide(video);
                if ((reason !== null) !== expected) {
                    throw new Error(`${name} ${JSON.stringify(flags)}: hideReason ${reason}, old shouldHide ${expected}`);
                }
                expect(video.shouldHide()).toBe(expected);
                if (reason) hiddenSeen.add(reason);
                checked++;
            }
        }
        expect(checked).toBe(Object.keys(CARDS).length * (1 << FLAGS.length));
        expect([...hiddenSeen].sort()).toEqual(['collab', 'duration-longer', 'duration-shorter', 'live',
            'members-only', 'premiere', 'shorts', 'title-pattern', 'watched']);
    });

    test('the first matching rule wins', () => {
        const all = Object.fromEntries(FLAGS.map(f => [f, true]));
        all.exempt = false;

        let video = makeCard(CARDS.short);
        apply(all);
        video.isStored = true;
        expect(video.hideReason()).toBe('watched');
        video.isStored = false;
        expect(video.hideReason()).toBe('shorts');

        video = makeCard(CARDS.plain);
        apply({ ...all, stored: false });
        video.isStored = false;
        expect(video.hideReason()).toBe('duration-shorter');
        apply({ ...all, shorter: false });
        expect(video.hideReason()).toBe('title-pattern');
        apply({ ...all, shorter: false, title: false });
        expect(video.hideReason()).toBe(null);

        video = makeCard(CARDS.collab);
        apply({ ...all, shorter: false, title: false });
        video.isStored = false;
        expect(video.hideReason()).toBe('collab');

        video = makeCard(CARDS.members);
        apply({ ...all, shorter: false, longer: false, title: false });
        video.isStored = false;
        expect(video.hideReason()).toBe('members-only');
        apply({ ...all, shorter: false, longer: false, title: false, exempt: true });
        expect(video.hideReason()).toBe(null);
    });

    test('a watched mix is not hidden as watched', () => {
        const video = makeCard(CARDS.mix);
        apply({ hideWatched: true });
        video.isStored = true;
        expect(video.hideReason()).toBe(null);
    });

    test('hide() records the reason on the card', () => {
        const video = makeCard(CARDS.long);
        apply({ longer: true });
        video.hide();
        expect(video.containingDiv.dataset.ybsHiddenReason).toBe('duration-longer');
    });
});
