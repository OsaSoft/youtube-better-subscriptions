// What page a URL is and which video it names: the one place that decides it. Page routing
// (pageHandler.js), what the watch and Shorts pages store (vid.js), the toolbar popup
// (popupStatus.js), the layout check (layoutCheck.js) and the cards (videos/Video.js) all ask here.
// Video ids are checked with isVideoId() (historyCore.js), channel paths with channelPagePrefix()
// (channelExceptions.js).

// The hosts the extension works on; m. is routed like www. Every other host the manifest matches
// (music., studio., tv., …) gets nothing: no video stored, no feed logic, no layout check.
const ROUTE_SUPPORTED_HOSTS = Object.freeze(["www.youtube.com", "youtube.com", "m.youtube.com"]);
// What relative links (card hrefs) are read against
const ROUTE_DEFAULT_BASE = "https://www.youtube.com";
// The channel tabs whose videos the extension filters
const ROUTE_CHANNEL_TABS = Object.freeze(["/videos", "/streams"]);

// The page kinds whose videos the extension filters (subs.js), each behind its setting
const ROUTE_FEED_KINDS = Object.freeze(["subscriptions", "home", "channel", "playlist"]);
const ROUTE_FEED_SETTINGS = Object.freeze({
    "home": "settings.hide.watched.support.home",
    "channel": "settings.hide.watched.support.channel",
    "playlist": "settings.hide.watched.support.playlist",
});

function buildRoute(supported, kind, path, videoId = null, listId = null) {
    let key;
    switch (kind) {
        case "video":
        case "short":
            key = kind + ":" + videoId;
            break;
        case "playlist":
            key = kind + ":" + listId;
            break;
        case "channel":
        case "other":
            key = kind + ":" + path;
            break;
        default:
            key = kind;
    }
    return {supported, kind, videoId, listId, path, key};
}

// The page a URL is, read against base (default https://www.youtube.com) when it's relative:
// {supported, kind, videoId, listId, path, key}
// - supported: the host is one the extension works on; when it isn't, kind is "other"
// - kind: "home" (/), "subscriptions" (/feed/subscriptions), "video" (/watch with a video id in v),
//   "short" (/shorts/<video id>), "channel" (a channel's /videos or /streams tab), "playlist"
//   (/playlist with a list), or "other" (anything else, a malformed URL included)
// - videoId: the video a "video" or "short" page plays, else null
// - listId: a playlist page's list, or the playlist a video plays from, else null
// - path: the path without a trailing slash ("" for the home page)
// - key: the page's identity, which changes when another page is shown: the kind and the video
//   (video, short), list (playlist) or path (channel, other). Timestamps, hashes, a video's
//   playlist and other parameters don't change it.
function parseRoute(url, base = ROUTE_DEFAULT_BASE) {
    let parsed;
    try {
        parsed = new URL(url, base);
    } catch (e) {
        return buildRoute(false, "other", "");
    }
    let path = parsed.pathname.replace(/\/$/, "");
    if (!/^https?:$/.test(parsed.protocol) || !ROUTE_SUPPORTED_HOSTS.includes(parsed.hostname)) {
        return buildRoute(false, "other", path);
    }

    if (path === "") {
        return buildRoute(true, "home", path);
    }
    if (path === "/feed/subscriptions") {
        return buildRoute(true, "subscriptions", path);
    }
    if (path === "/watch") {
        let videoId = parsed.searchParams.get("v");
        if (isVideoId(videoId)) {
            return buildRoute(true, "video", path, videoId, parsed.searchParams.get("list") || null);
        }
        return buildRoute(true, "other", path);
    }
    if (path === "/playlist") {
        let listId = parsed.searchParams.get("list");
        return listId ? buildRoute(true, "playlist", path, null, listId) : buildRoute(true, "other", path);
    }
    let short = /^\/shorts\/([^/]+)$/.exec(path);
    if (short) {
        return isVideoId(short[1]) ? buildRoute(true, "short", path, short[1]) : buildRoute(true, "other", path);
    }
    let channelPrefix = channelPagePrefix(path);
    // "/@" alone names no channel
    if (channelPrefix && channelPrefix !== "/@" && ROUTE_CHANNEL_TABS.includes(path.slice(channelPrefix.length))) {
        return buildRoute(true, "channel", path);
    }
    return buildRoute(true, "other", path);
}

// The page this tab shows
function getCurrentRoute() {
    return parseRoute(window.location.href);
}

// What a card's link (its href, relative or absolute) says about the card: {videoId, isShort, isMix,
// isAd}. An ad (no link, or a link through adurl) has no video id and counts as a Short for "Hide
// Shorts". A Short is a link to /shorts/<video id>; a video a link to /watch with a video id in v,
// wherever v is in the query. Anything else (another page, another site, a malformed link) has no
// video id. A mix is a link with start_radio=1.
function parseCardLink(href) {
    if (typeof href !== "string" || href.includes("adurl")) {
        return {videoId: null, isShort: true, isMix: false, isAd: true};
    }
    let route = parseRoute(href);
    let isVideo = route.kind === "video" || route.kind === "short";
    return {
        videoId: isVideo ? route.videoId : null,
        isShort: route.kind === "short",
        isMix: href.includes("start_radio=1"),
        isAd: false,
    };
}

// Whether the settings given turn the feed logic on for a page kind: the subscriptions feed always,
// home, channel and playlist pages each by its setting, anything else never
function isFeedKindTurnedOn(kind, currentSettings) {
    if (kind === "subscriptions") {
        return true;
    }
    let key = ROUTE_FEED_SETTINGS[kind];
    return Boolean(key && currentSettings && currentSettings[key]);
}
