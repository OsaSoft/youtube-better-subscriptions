// --- Layout break warning (#307) ---
// When YouTube changes its page layout, the extension's selectors (queries.js) stop matching and it
// quietly does nothing. On the subscriptions feed, compare what YouTube shows, counted with a broad
// selector that doesn't depend on queries.js (links to /watch with a video id), with what the extension
// recognises. YouTube showing videos while the extension recognises none for a while is a break:
// tell the user once per extension version per day, with a link to report it.

// Every string the user sees, in one place. The banner's are in the interface language (#309), looked
// up when used: the language chosen in settings loads after this script.
const LAYOUT_WARNING_STRINGS = Object.freeze({
    get message() {
        return msg("layout_warningMessage");
    },
    get report() {
        return msg("layout_warningReport");
    },
    get dismiss() {
        return msg("layout_warningDismiss");
    },
    // The issue's title and body stay in English whatever the UI language: the maintainer reads them
    issueTitle: "Layout change: the extension doesn't recognise the subscriptions feed",
    issueIntro: "Better Subscriptions showed its \"YouTube changed its layout\" warning.",
    issueVersion: "Extension version",
    issueBrowser: "Browser",
    issuePage: "Page",
    issuePageSubscriptions: "subscriptions feed",
    issueYouTubeVideos: "Videos YouTube shows",
    issueCards: "Cards the extension recognised",
    issueVideoIds: "Video ids the extension could read",
    issueFooter: "<!-- Anything else you noticed? Please don't paste channel names, video titles or links. -->",
});

const LAYOUT_WARNING_ID = PREFIX + "layout-warning";
// {version, day}: when the warning was last shown, in storage.local
const LAYOUT_WARNING_SHOWN_KEY = "layout_warning_shown";
const LAYOUT_ISSUE_URL = "https://github.com/OsaSoft/youtube-better-subscriptions/issues/new";

const LAYOUT_CHECK_INTERVAL_MS = 2000;
// YouTube must show at least this many videos: a feed with a few videos (or none) never alarms
const LAYOUT_CHECK_MIN_VIDEOS = 6;
// consecutive broken samples before warning (about 10 seconds), so a page still building never does
const LAYOUT_CHECK_BROKEN_SAMPLES = 5;
// the check gives up after the feed was on screen this long: a break shows right after it renders
const LAYOUT_CHECK_MAX_MS = 120000;

let layoutCheckTimer = null;
// bumped by stopLayoutCheck(): a check awaiting storage sees it changed and doesn't show the banner
let layoutCheckRun = 0;

// The subscriptions feed on screen. YouTube keeps pages visited earlier as hidden ytd-browse elements.
function getSubscriptionsFeedRoot() {
    return document.querySelector('ytd-browse[page-subtype="subscriptions"]:not([hidden])');
}

// Shelves ("Most relevant", Shorts) are left out of both counts: whether the extension handles them
// says nothing about the feed's grid
function isInShelf(elem) {
    return elem.closest("ytd-rich-section-renderer") != null;
}

function isSignedOut() {
    return document.querySelector('ytd-masthead a[href*="ServiceLogin"]') != null;
}

// What YouTube shows and what the extension recognises of it:
// {youtubeVideos, cards, videoIds, broken}
function measureFeedLayout(root = getSubscriptionsFeedRoot()) {
    let result = {youtubeVideos: 0, cards: 0, videoIds: 0, broken: false};
    if (!root) {
        return result;
    }

    let youtubeIds = new Set();
    // v may stand anywhere in the query (/watch?list=…&v=…); read as a card's link is (route.js), so
    // an ad's link doesn't count, and Shorts aren't the feed's grid
    for (let link of root.querySelectorAll('a[href*="/watch"]')) {
        if (isInShelf(link)) {
            continue;
        }
        let card = parseCardLink(link.getAttribute("href"));
        if (card.videoId && !card.isShort) {
            youtubeIds.add(card.videoId);
        }
    }

    // vidQuery() leaves out the cards the extension hid: those were recognised too
    let cards = [...root.querySelectorAll(vidQuery() + ", ." + HIDDEN_CLASS)]
        .filter(card => !isPlaylistSection(card) && !isInShelf(card));
    let readIds = new Set();
    for (let card of cards) {
        // null, or a video id
        let id = getVideoId(card);
        if (id) {
            readIds.add(id);
        }
    }

    result.youtubeVideos = youtubeIds.size;
    result.cards = cards.length;
    result.videoIds = readIds.size;
    result.broken = result.youtubeVideos >= LAYOUT_CHECK_MIN_VIDEOS && (result.cards === 0 || result.videoIds === 0);
    return result;
}

// The subscriptions feed of a host the extension works on (route.js)
function isOnSubscriptionsFeed() {
    return getCurrentRoute().kind === "subscriptions";
}

// Watches the subscriptions feed for a while after it loads (see initSubs)
function startLayoutCheck() {
    stopLayoutCheck();
    if (!settings["settings.warn.layout.break"] || !isOnSubscriptionsFeed()) {
        return;
    }

    // time on screen only: a tab opened in the background is checked once the user switches to it
    let visibleMs = 0;
    let brokenSamples = 0;
    layoutCheckTimer = window.setInterval(function () {
        try {
            if (!isOnSubscriptionsFeed() || visibleMs > LAYOUT_CHECK_MAX_MS) {
                stopLayoutCheck();
                return;
            }
            // a background tab may not render; a signed-out feed has no videos to recognise
            if (document.hidden) {
                brokenSamples = 0;
                return;
            }
            visibleMs += LAYOUT_CHECK_INTERVAL_MS;
            if (isSignedOut()) {
                brokenSamples = 0;
                return;
            }

            let layout = measureFeedLayout();
            if (!layout.broken) {
                brokenSamples = 0;
                // the extension recognises the feed: nothing more to check on this page
                if (layout.youtubeVideos >= LAYOUT_CHECK_MIN_VIDEOS) {
                    stopLayoutCheck();
                }
                return;
            }

            brokenSamples++;
            if (brokenSamples >= LAYOUT_CHECK_BROKEN_SAMPLES) {
                stopLayoutCheck();
                reportLayoutBreak(layout, layoutCheckRun);
            }
        } catch (e) {
            logError(e);
        }
    }, LAYOUT_CHECK_INTERVAL_MS);
}

// The feed being left: stop before stopSubs() does, which waits for the navigation to finish, so a
// check finishing in between doesn't use up the day's warning on a page that's going away
document.addEventListener("yt-navigate-start", function () {
    stopLayoutCheck();
});

function stopLayoutCheck() {
    layoutCheckRun++;
    if (layoutCheckTimer != null) {
        window.clearInterval(layoutCheckTimer);
        layoutCheckTimer = null;
    }
}

// The local date, YYYY-MM-DD
function getLocalDay(date = new Date()) {
    let pad = n => String(n).padStart(2, "0");
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());
}

function getExtensionVersion() {
    try {
        return brwsr.runtime.getManifest().version;
    } catch (e) {
        return "unknown";
    }
}

// At most once per extension version per day
function shouldShowLayoutWarning(lastShown, version, day) {
    return !(lastShown && lastShown.version === version && lastShown.day === day);
}

// "Firefox 133", "Chrome 131": the browser's name and major version, nothing else of the user agent
function describeBrowser(userAgent) {
    const browsers = [
        ["Edge", /Edg\/(\d+)/],
        ["Opera", /OPR\/(\d+)/],
        ["Firefox", /Firefox\/(\d+)/],
        ["Chrome", /Chrome\/(\d+)/],
        ["Safari", /Version\/(\d+)[.\d]* .*Safari\//],
    ];
    for (let [name, pattern] of browsers) {
        let match = pattern.exec(userAgent || "");
        if (match) {
            return name + " " + match[1];
        }
    }
    return "unknown";
}

// A new GitHub issue pre-filled with the version, browser, page type and the counts: no personal data
function buildLayoutIssueUrl(layout, version, browser) {
    const s = LAYOUT_WARNING_STRINGS;
    let body = [
        s.issueIntro,
        "",
        "- " + s.issueVersion + ": " + version,
        "- " + s.issueBrowser + ": " + browser,
        "- " + s.issuePage + ": " + s.issuePageSubscriptions,
        "- " + s.issueYouTubeVideos + ": " + layout.youtubeVideos,
        "- " + s.issueCards + ": " + layout.cards,
        "- " + s.issueVideoIds + ": " + layout.videoIds,
        "",
        s.issueFooter,
    ].join("\n");
    return LAYOUT_ISSUE_URL + "?title=" + encodeURIComponent(s.issueTitle + " (v" + version + ")")
        + "&body=" + encodeURIComponent(body);
}

async function reportLayoutBreak(layout, run) {
    logWarn("YouTube shows " + layout.youtubeVideos + " videos but the extension recognises "
        + layout.cards + " cards and reads " + layout.videoIds + " video ids: YouTube's layout probably changed");

    let version = getExtensionVersion();
    let day = getLocalDay();
    let items = await new Promise(resolve => brwsr.storage.local.get(LAYOUT_WARNING_SHOWN_KEY, resolve));
    // left the page while reading storage
    if (run !== layoutCheckRun) {
        return;
    }
    if (!shouldShowLayoutWarning(items && items[LAYOUT_WARNING_SHOWN_KEY], version, day)) {
        return;
    }
    brwsr.storage.local.set({[LAYOUT_WARNING_SHOWN_KEY]: {version, day}});
    showLayoutWarning(buildLayoutIssueUrl(layout, version, describeBrowser(navigator.userAgent)));
}

function showLayoutWarning(issueUrl) {
    removeLayoutWarning();
    const s = LAYOUT_WARNING_STRINGS;

    let banner = document.createElement("div");
    banner.id = LAYOUT_WARNING_ID;
    banner.className = "subs-layout-warning";
    banner.setAttribute("role", "status");

    let icon = buildSvgIcon([
        ["path", {"d": "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"}],
        ["line", {"x1": "12", "y1": "9", "x2": "12", "y2": "13"}],
        ["line", {"x1": "12", "y1": "17", "x2": "12.01", "y2": "17"}],
    ]);
    icon.classList.add("subs-layout-warning__icon");

    let text = document.createElement("span");
    text.className = "subs-layout-warning__text";

    let link = document.createElement("a");
    link.className = "subs-layout-warning__link";
    link.href = issueUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = s.report;

    let close = document.createElement("button");
    close.type = "button";
    close.className = "subs-layout-warning__close";
    close.setAttribute("aria-label", s.dismiss);
    close.title = s.dismiss;
    close.appendChild(buildSvgIcon([
        ["line", {"x1": "18", "y1": "6", "x2": "6", "y2": "18"}],
        ["line", {"x1": "6", "y1": "6", "x2": "18", "y2": "18"}],
    ]));
    close.addEventListener("click", removeLayoutWarning);

    banner.addEventListener("keydown", function (event) {
        if (event.key === "Escape") {
            removeLayoutWarning();
        }
    });

    banner.append(icon, text, link, close);
    // first in the tab order, so the keyboard reaches it without going through the whole feed
    document.body.prepend(banner);
    // a live region filled after it's in the page, or screen readers may not announce it
    window.setTimeout(function () {
        text.textContent = s.message;
    }, 100);
}

function removeLayoutWarning() {
    let banner = document.getElementById(LAYOUT_WARNING_ID);
    if (banner) {
        banner.remove();
    }
}
