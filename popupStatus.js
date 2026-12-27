// Answers the toolbar popup (#308, pages/popup): what this tab's page is, how many videos the
// extension hides on it and why, and switches "Hide watched" for it.

// The feed-like page the extension may filter (as pageHandler.js routes it), or null
function getFeedPageType(route = getCurrentRoute()) {
    return ROUTE_FEED_KINDS.includes(route.kind) ? route.kind : null;
}

// Whether the settings turn filtering on for a feed page type (the subscriptions feed always is)
function isFeedPageTurnedOn(type) {
    return isFeedKindTurnedOn(type, settings);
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

// pageKind: "feed" (filtered now), "loading" (will be once settings and the page have loaded),
// "watch" or "short" (nothing is hidden; recordsWatched: the video is stored as watched),
// "inactive" (not filtered: another page, or one turned off in settings; feedPage says which feed
// page it is, if any)
function getPopupStatus() {
    // a host the extension doesn't work on (e.g. music.youtube.com) is "other": inactive
    let route = getCurrentRoute();
    let feedPage = getFeedPageType(route);
    let status = {pageKind: "inactive", feedPage: feedPage};

    if (route.kind === "video" || route.kind === "short") {
        status.pageKind = route.kind === "video" ? "watch" : "short";
        status.recordsWatched = Boolean(watchedVideos["w" + route.videoId]);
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
