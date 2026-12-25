// Answers the toolbar popup (#308, pages/popup): what this tab's page is, how many videos the
// extension hides on it and why, and switches "Hide watched" for it.

// The feed-like page the extension may filter (as pageHandler.js routes it), or null
function getFeedPageType() {
    let page = getCurrentPage();
    if (page === "/feed/subscriptions") {
        return "subscriptions";
    }
    if (page === "") {
        return "home";
    }
    if (page === "/playlist") {
        return location.hostname.startsWith("music.") ? null : "playlist";
    }
    if (page.includes("/videos") || page.includes("/streams")) {
        return "channel";
    }
    return null;
}

// Whether the settings turn filtering on for a feed page type (the subscriptions feed always is)
function isFeedPageTurnedOn(type) {
    switch (type) {
        case "subscriptions":
            return true;
        case "home":
            return Boolean(settings["settings.hide.watched.support.home"]);
        case "playlist":
            return Boolean(settings["settings.hide.watched.support.playlist"]);
        case "channel":
            return Boolean(settings["settings.hide.watched.support.channel"]);
        default:
            return false;
    }
}

// The cards hidden on the page now, counted once each under the rule that hid them: cards YouTube
// removed, shown again or kept on a page visited earlier don't count
function countHiddenVideos(items) {
    let counts = {};
    let total = 0;
    for (let item of new Set(items)) {
        if (!item.isConnected || !item.classList.contains(HIDDEN_CLASS) || isOnInactivePage(item)) {
            continue;
        }
        // the rule that hides it now (e.g. a Short hidden as a Short and since marked watched counts
        // as watched, as Hide watched comes first), or the one it was hidden by when no full rule
        // applies any more to what the card shows
        let reason = new SubscriptionVideo(item).hideReason() || item.dataset.ybsHiddenReason;
        if (!reason) {
            continue;
        }
        counts[reason] = (counts[reason] || 0) + 1;
        total++;
    }
    return {counts, total};
}

// The video a /watch or /shorts/<id> page plays, or null (a channel's Shorts tab plays none)
function getOpenVideoId(page) {
    if (page === "/watch") {
        return new URLSearchParams(location.search).get("v");
    }
    let short = /^\/shorts\/([^/]+)/.exec(page);
    return short ? short[1] : null;
}

// pageKind: "feed" (filtered now), "loading" (will be once settings and the page have loaded),
// "watch" or "short" (nothing is hidden; recordsWatched: the video is stored as watched),
// "inactive" (not filtered: another page, or one turned off in settings; feedPage says which feed
// page it is, if any)
function getPopupStatus() {
    let feedPage = getFeedPageType();
    let status = {pageKind: "inactive", feedPage: feedPage};

    let page = getCurrentPage();
    let videoId = getOpenVideoId(page);
    if (videoId) {
        status.pageKind = page === "/watch" ? "watch" : "short";
        status.recordsWatched = Boolean(watchedVideos["w" + videoId]);
    } else if (!settingsLoaded) {
        status.pageKind = feedPage ? "loading" : "inactive";
    } else if (feedPage && isFeedPageTurnedOn(feedPage)) {
        // the feed observer runs from the end of initSubs() until stopSubs()
        status.pageKind = feedObserver ? "feed" : "loading";
    }

    if (status.pageKind === "feed") {
        let {counts, total} = countHiddenVideos(document.querySelectorAll(hiddenVideoQuery()));
        status.hideWatched = Boolean(hideWatched);
        status.counts = counts;
        status.total = total;
        status.durationMinutes = {
            shorter: durationFilterMinutes("settings.hide.duration.shorter", "settings.hide.duration.shorter.minutes"),
            longer: durationFilterMinutes("settings.hide.duration.longer", "settings.hide.duration.longer.minutes"),
        };
    }
    return status;
}

// Same as clicking the in-page switch, when it would change anything
function setHideWatchedFromPopup(value) {
    if (feedObserver && Boolean(hideWatched) !== Boolean(value)) {
        hideWatchedChanged();
    }
    return getPopupStatus();
}

function onPopupMessage(message, sender, sendResponse) {
    if (!message || sender.id !== brwsr.runtime.id) {
        return;
    }
    try {
        if (message.action === POPUP_STATUS_ACTION) {
            sendResponse(getPopupStatus());
        } else if (message.action === POPUP_SET_HIDE_WATCHED_ACTION) {
            sendResponse(setHideWatchedFromPopup(message.value));
        }
    } catch (e) {
        logError(e);
        sendResponse({pageKind: "error"});
    }
}

brwsr.runtime.onMessage.addListener(onPopupMessage);
