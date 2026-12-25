let hideWatched = null;
let hidePremieres = null;
let hideShorts = null;
let hideLives = null;
let hideMembersOnly = null;
let hideCollabsUnsubscribed = null;
let hideMostRelevant = null;
let intervalId = null;
let feedObserver = null;
let feedSectionsFrame = null;
// bumped by stopSubs(): an initSubs() still awaiting storage when a navigation unloads the page
// sees it changed and stops, so it can't build controls or start a scan on the next page
let subsRun = 0;
// from the start of initSubs() until stopSubs(): the feed is being set up or handled
let subsStarted = false;
// the feed was stopped on this page because its page type was turned off in the settings: turned on
// again before a navigation, Hide watched is as the user left it (see initSubs)
let feedStoppedBySettings = false;
// whether the user switched Hide watched on this page (header switch or toolbar popup): from then on
// no settings change sets it (see feedSettingsChanged)
let hideWatchedSwitched = false;

// Settings that change nothing on a feed already set up: the changelog switch, the log level (read
// where it's used), auto-store (read for each video), Hide watched's default and whether it's kept
// (read by initSubs(): a change never flips the switch), and the page types (see applySettingsToFeed)
const SETTINGS_WITHOUT_FEED_EFFECT = new Set([
    "settings.changelog.auto.open",
    "settings.log.level",
    "settings.hide.watched.auto.store",
    "settings.hide.watched.default",
    "settings.hide.watched.keep.state",
    "settings.hide.watched.support.home",
    "settings.hide.watched.support.channel",
    "settings.hide.watched.support.playlist",
]);
// the setting that turns the extension on for each feed page type (see getFeedPageType)
const FEED_PAGE_TYPE_SETTINGS = {
    home: "settings.hide.watched.support.home",
    channel: "settings.hide.watched.support.channel",
    playlist: "settings.hide.watched.support.playlist",
};

// Cards the feed observer reacts to. List-view sections (ytd-item-section-renderer) are left to the
// periodic scan: a mutation anywhere in a section would otherwise rescan it. Playlist rows are small,
// like grid cards.
const FEED_CARD_QUERY = "ytd-rich-item-renderer, ytd-grid-video-renderer, " + playlistVideoQuery();

function isYouTubeWatched(item) {
    let ytWatchedPercentThreshold = settings["settings.mark.watched.youtube.watched"];
    // not from a stale cache: such a video is stored as watched (see settingsReady in settingsLoader.js)
    return ytWatchedPercentThreshold === true && settingsSyncSettled && pendingSettingsDeliveries === 0 && (
            (item.querySelectorAll("yt-formatted-string.style-scope.ytd-thumbnail-overlay-playback-status-renderer").length > 0 || //has "WATCHED" on thumbnail
                    item.querySelectorAll("#progress.style-scope.ytd-thumbnail-overlay-resume-playback-renderer").length > 0 || //has progress bar on thumbnail TODO allow percentage threshold
                    item.querySelectorAll(".ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment").length > 0 || // new YT layout as of 09/2025
                    item.querySelectorAll("thumbnail-overlay-progress-bar-view-model").length > 0) || // new lockupViewModel layout as of 01/2026
            item.hasAttribute("is-dismissed") //also hide empty blocks left in by pressing "HIDE" button
    )
}

function hideWatchedChanged(event) {
    try {
        // missing when the header had no place for it; the toolbar popup (#308) switches it too
        let toggle = document.getElementById(HIDE_WATCHED_TOGGLE);
        log("Hide Watched checkbox was changed. New value is: " + !hideWatched);
        hideWatchedSwitched = true;

        if (hideWatched) {
            hideWatched = false;
            if (toggle) {
                toggle.classList.remove("subs-btn-hide-watched-checked");
                toggle.classList.add("subs-btn-hide-watched-unchecked");
            }
            showWatched();
            // showWatched() shows every hidden card: hide again the ones the other filters hide
            removeWatchedAndAddButton();
        } else {
            hideWatched = true;
            if (toggle) {
                toggle.classList.remove("subs-btn-hide-watched-unchecked");
                toggle.classList.add("subs-btn-hide-watched-checked");
            }
            removeWatchedAndAddButton();
        }
    } catch (e) {
        logError(e);
    }
}

function collapseSectionChanged(event) {
    try {
        let checkbox = event.target;
        log("Checkbox for section " + checkbox.getAttribute("id") + " changed. New value is: " + checkbox.checked);

        let contentDiv = checkbox.closest(sectionDismissableQuery()).querySelector(sectionContentsQuery());
        if (checkbox.checked) {
            contentDiv.style.display = '';
        } else {
            contentDiv.style.display = 'none';
            loadMoreVideos();
        }
    } catch (e) {
        logError(e);
    }
}

function markAllAsWatched(event) {
    // a held-down Enter or Space would run it again and again
    if (event && event.repeat) {
        return;
    }
    let els = document.querySelectorAll(vidQuery());
    // for the Undo (#306): the videos this changed from unwatched to watched, by id, each with the
    // timestamp of the operation written and its cards (a video can be on more than one)
    let batch = new Map();

    for (let item of els) {
        if (isPlaylistSection(item) || isOnInactivePage(item)) continue;
        let vid = new SubscriptionVideo(item);
        if (!vid.videoId) continue;
        let entry = batch.get(vid.videoId);
        if (entry) {
            // another card of a video this batch just marked
            entry.items.push(item);
            vid.markWatched({sync: false});
            continue;
        }
        // videos already watched aren't part of the batch: Undo leaves them watched
        let wasWatched = vid.isStored;
        vid.markWatched({sync: false});
        let markedAt = watchedVideos['w' + vid.videoId];
        if (!wasWatched && markedAt) {
            batch.set(vid.videoId, {markedAt, items: [item]});
        }
    }
    // once for the whole batch, not once per video, and not at all when nothing changed
    if (batch.size > 0) {
        syncWatchedVideos();
    }
    // now rather than at the next scan, so no empty shelf stays on screen
    hideEmptyShelves();

    // from the keyboard (Enter or Space on the button), focus goes to the notice's Undo button
    let fromKeyboard = Boolean(event && (event.type === "keydown" || event.detail === 0));
    showMarkAllNotice(batch.size, () => undoMarkAllAsWatched(batch), fromKeyboard);

    loadMoreVideos();
}

// Undo of a "Mark all as watched" (batch: see markAllAsWatched): its videos go back to unwatched and
// their cards come back. A video marked unwatched (or watched again) since, here or on another
// device, is left as it is. Returns how many videos went back to unwatched.
function undoMarkAllAsWatched(batch) {
    let undone = 0;
    let shown = false;
    for (let [videoId, {markedAt, items}] of batch) {
        if (watchedVideos['w' + videoId] !== markedAt) {
            continue;
        }
        // At least a second after the batch: sync keeps whole seconds, and on a tie other devices
        // keep "watched" (see mergeSyncedVideoOperation). Marking it watched again within that
        // second keeps "unwatched" on other devices.
        unwatchVideo(videoId, Math.max(Date.now(), markedAt + 1000));
        undone++;
        for (let item of items) {
            // YouTube may have reused the card for another video, or dropped it
            if (item.isConnected && getVideoId(item) === videoId) {
                rejudgeCard(item);
                shown = true;
            }
        }
    }

    if (undone > 0) {
        syncWatchedVideos();
        // cards of these videos that loaded (and were hidden) after the batch
        shown = showNoLongerWatchedCards() > 0 || shown;
    }
    if (shown) {
        processSections();
    }
    log("Undid \"Mark all as watched\" for " + undone + " videos");
    return undone;
}

function loadMoreVideos() {
    // the user stopped YouTube from loading older videos (see addStopLoadingButton)
    if (document.documentElement.hasAttribute(STOP_LOADING_ATTR)) {
        return;
    }
    log("Loading more videos");

    // workaround to load more videos, slightly scroll in the sidebar :)
    let sidebar = document.getElementById("guide-inner-content");
    if (!sidebar) return;
    let top = sidebar.scrollTop;
    // +1 -1 so the scroll moves a bit even if its at complete bottom or top
    sidebar.scrollTop += 1;
    sidebar.scrollTop -= 1;
    // move it back to original position
    sidebar.scrollTop = top;
}

// Whether a mutation is only our own button work: a button container put in or taken out, or the
// compact layout's wrapper put around the ⋮ (which moves YouTube's button into it)
function isOwnButtonChange(record) {
    if (record.type !== "childList") {
        return false;
    }
    for (let node of record.addedNodes) {
        if (node.nodeType !== 1 || !(node.classList.contains("subs-btn-container") || node.classList.contains("subs-btn-compact-wrapper"))) {
            return false;
        }
    }
    for (let node of record.removedNodes) {
        if (node.nodeType !== 1 || !(node.classList.contains("subs-btn-container")
                || (node.parentElement && node.parentElement.classList.contains("subs-btn-compact-wrapper")))) {
            return false;
        }
    }
    return true;
}

// MutationObserver callback: runs as a microtask right after YouTube's DOM change, before the
// browser paints, so a card is first painted with its button already in place (no row jump, no
// pop-in). Only the cards touched by the mutations are processed, not the whole feed. Hidden ones too:
// they may show another video now.
function onFeedMutations(records) {
    try {
        let cards = new Set();
        // list-view sections aren't in FEED_CARD_QUERY, but the scan doesn't see them once hidden
        let cardQuery = FEED_CARD_QUERY + ", ." + HIDDEN_CLASS;
        for (let record of records) {
            let target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
            // our own buttons being built or swapped
            if (!target || target.closest(".subs-btn-container, .subs-btn-compact-wrapper") || isOwnButtonChange(record)) {
                continue;
            }
            if (record.type === "attributes") {
                // a link that leads to another video now
                let card = target.closest(cardQuery);
                if (card) {
                    cards.add(card);
                }
                continue;
            }
            if (record.type === "characterData" || record.addedNodes.length === 0) {
                // text changed in place or something taken out: only hidden cards need that, e.g. a
                // duration written into the badge, or the badge of a card hidden for its duration removed
                let card = target.closest("." + HIDDEN_CLASS);
                if (card) {
                    cards.add(card);
                }
                continue;
            }
            for (let node of record.addedNodes) {
                if (node.nodeType === 3) {
                    // text filled into a hidden card, e.g. the duration into its badge
                    let card = target.closest("." + HIDDEN_CLASS);
                    if (card) {
                        cards.add(card);
                    }
                    continue;
                }
                if (node.nodeType !== 1 || node.classList.contains("subs-btn-container")) {
                    continue;
                }
                // a new card, or content arriving in a card YouTube added earlier
                let card = node.closest(cardQuery);
                if (card) {
                    cards.add(card);
                } else if (node.firstElementChild) {
                    node.querySelectorAll(FEED_CARD_QUERY).forEach(c => cards.add(c));
                }
            }
        }
        if (cards.size === 0) {
            return;
        }

        let query = vidQuery();
        let hiddenCount = 0;
        for (let card of cards) {
            if (!card.isConnected || isOnInactivePage(card)) {
                continue;
            }
            if (card.classList.contains(HIDDEN_CLASS)) {
                hiddenCardChanged(card);
            } else if (card.matches(query) && processRenderedVideo(card)) {
                hiddenCount++;
            }
        }

        // once per frame, however many mutation bursts hid cards in it
        if (hiddenCount > 0 && feedSectionsFrame == null) {
            feedSectionsFrame = window.requestAnimationFrame(function () {
                feedSectionsFrame = null;
                try {
                    processSections();
                    loadMoreVideos();
                } catch (e) {
                    logError(e);
                }
            });
        }
    } catch (e) {
        logError(e);
    } finally {
        // drop the records our own insertions just produced
        if (feedObserver) {
            feedObserver.takeRecords();
        }
    }
}

// The filters' switches as the settings have them (videos/Video.js reads them)
function assignFilterFlags() {
    hidePremieres = settings["settings.hide.premieres"];
    hideShorts = settings["settings.hide.shorts"];
    hideLives = settings["settings.hide.lives"];
    hideMembersOnly = settings["settings.hide.members.only"];
    hideCollabsUnsubscribed = settings["settings.hide.collabs.unsubscribed"];
    hideMostRelevant = settings["settings.hide.most.relevant"];
}

function startScanInterval() {
    window.clearInterval(intervalId);
    // always scan: buttons and the other filters must reach late-loaded videos
    // even with hide watched off (shouldHide() already respects hideWatched)
    intervalId = window.setInterval(function () {
        try {
            removeWatchedAndAddButton();
        } catch (e) {
            logError(e);
        }
    }, settings["settings.hide.watched.refresh.rate"]);
}

// sameVisit: the page was handled before in this visit (its page type was turned off and on again in
// the settings), so Hide watched stays as the user left it
async function initSubs({sameVisit = false} = {}) {
    log("Initializing subs page...");
    const run = subsRun;
    subsStarted = true;

    await loadWatchedVideos();
    if (run !== subsRun) {
        log("Initializing subs page... superseded by a navigation");
        return;
    }

    // before the first hide pass, so no card is hidden by mistake
    await loadChannelExceptions();
    if (run !== subsRun) {
        log("Initializing subs page... superseded by a navigation");
        return;
    }

    if (hideWatched == null || (!settings["settings.hide.watched.keep.state"] && !sameVisit)) {
        hideWatched = settings["settings.hide.watched.default"];
        hideWatchedSwitched = false;
    }
    assignFilterFlags();

    if (hideCollabsUnsubscribed && isSubscriptionsPage()) {
        buildSubscriptionCache();
    }
    // pageContext.js tells the channel exceptions which channel each card and the channel page belong to
    if (hidePremieres || hideLives || hideMembersOnly) {
        _injectPageContextScript();
    }

    // before buildUI() applies it and before the first hide pass, which may ask YouTube for more videos
    await loadStopLoadingOlder();
    if (run !== subsRun) {
        log("Initializing subs page... superseded by a navigation");
        return;
    }

    buildUI();

    startScanInterval();

    // YouTube renders the feed after this point and keeps adding cards on scroll; handle each card
    // as it appears instead of waiting for the next interval tick, which stays as a safety net
    if (feedObserver) {
        feedObserver.disconnect();
    }
    feedObserver = new MutationObserver(onFeedMutations);
    // href: YouTube can put another video in a card by changing only its links. Text: it can write a
    // duration into a badge that is already there (hidden cards only, see onFeedMutations).
    feedObserver.observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ["href"], characterData: true});

    removeWatchedAndAddButton();

    // warn if YouTube shows videos the extension doesn't recognise (#307); subscriptions feed only
    if (isSubscriptionsPage()) {
        startLayoutCheck();
    }

    log("Initializing subs page... DONE");
}

// The saved settings changed (here, in another tab, on another device, or sync answering after the
// page started from the cache): the feed follows without a reload
settingsChangedCallbacks.push(feedSettingsChanged);

// Cards YouTube shows as watched were left alone while only the cache was known (isYouTubeWatched)
// Once a change that came with the answer has been applied: it may have stopped the feed.
settingsReady.then(() => settingsDelivery).then(scanForYouTubeWatched);

// Judges the cards again that isYouTubeWatched() left alone while the saved settings weren't known or
// a change of them was still being applied
function scanForYouTubeWatched() {
    try {
        if (!feedObserver || !settings["settings.mark.watched.youtube.watched"] || pendingSettingsDeliveries > 0) {
            return;
        }
        if (navigatingAway) {
            // with the rebuild, if the navigation is cancelled
            settingsChangedWhileNavigating = true;
            return;
        }
        // the ones hidden for another reason meanwhile too
        document.querySelectorAll(hiddenVideoQuery()).forEach(item => changedHiddenCards.add(item));
        removeWatchedAndAddButton();
    } catch (e) {
        logError(e);
    }
}

function feedSettingsChanged(oldSettings, newSettings, {initial, changedKeys}) {
    try {
        // Hide watched keeps the state the page has; only sync's load-time answer replaces a cached
        // default, and only until the user switches it
        let newDefault = Boolean(newSettings["settings.hide.watched.default"]);
        let resetHideWatched = initial && !hideWatchedSwitched && hideWatched != null && Boolean(hideWatched) !== newDefault;
        if (resetHideWatched) {
            hideWatched = newDefault;
        }
        if (changedKeys.includes("settings.ui.language")) {
            // drawn again in the new language when next needed, on whatever page (localizeWatchedBadge)
            let badgeStyle = document.getElementById(WATCHED_BADGE_STYLE);
            if (badgeStyle) {
                badgeStyle.remove();
            }
        }
        let affectsFeed = resetHideWatched || changedKeys.some(key => !SETTINGS_WITHOUT_FEED_EFFECT.has(key));
        let pageTypeChanged = changedKeys.some(key => Object.values(FEED_PAGE_TYPE_SETTINGS).includes(key));
        if (!affectsFeed && !pageTypeChanged) {
            // the last of several changes: an earlier one's rebuild left YouTube-watched cards alone
            scanForYouTubeWatched();
            return;
        }
        assignFilterFlags();

        if (navigatingAway) {
            // the page being left stays as it is and the next one starts with these settings; if the
            // navigation is cancelled, this one is rebuilt with them
            settingsChangedWhileNavigating = true;
            return;
        }
        applySettingsToFeed(changedKeys, affectsFeed);
    } catch (e) {
        logError(e);
    }
}

// Brings the page in line with the settings: starts or stops the feed for its page type, and (rebuild)
// rebuilds a running feed. changedKeys: the settings that changed (null: any may have).
function applySettingsToFeed(changedKeys, rebuild = true) {
    let changed = key => changedKeys == null || changedKeys.includes(key);
    let pageType = getFeedPageType();
    let turnedOn = pageType != null && isFeedPageTurnedOn(pageType);

    if (subsStarted && !turnedOn) {
        log("Feed page turned off in settings");
        let wasRunning = feedObserver != null;
        stopSubs();
        if (wasRunning) {
            // not one stopped while still starting: Hide watched hadn't been set for this page yet
            feedStoppedBySettings = true;
            notifySettingsApplied();
        }
        return;
    }
    if (!subsStarted) {
        if (turnedOn && changed(FEED_PAGE_TYPE_SETTINGS[pageType])) {
            log("Feed page turned on in settings");
            let run = subsRun;
            initSubs({sameVisit: feedStoppedBySettings}).then(() => {
                if (run === subsRun && feedObserver) {
                    notifySettingsApplied();
                }
            }).catch(logError);
        }
        return;
    }
    if (!rebuild) {
        return;
    }

    if (changed("settings.hide.collabs.unsubscribed") && hideCollabsUnsubscribed && isSubscriptionsPage()) {
        // the filter can't tell who is subscribed until the list is in: scan again then, not only at
        // the next interval
        let run = subsRun;
        buildSubscriptionCache().then(() => {
            if (run === subsRun && feedObserver && !navigatingAway) {
                removeWatchedAndAddButton();
            }
        }).catch(logError);
    }
    if (hidePremieres || hideLives || hideMembersOnly) {
        _injectPageContextScript();
    }
    if (!feedObserver) {
        // initSubs() is still setting the page up: what it does from here on reads the new settings
        return;
    }

    if (changed("settings.hide.watched.refresh.rate")) {
        startScanInterval();
    }
    if (changed("settings.warn.layout.break")) {
        stopLayoutCheck();
        removeLayoutWarning();
        // only if it's on (startLayoutCheck reads the setting)
        if (isSubscriptionsPage()) {
            startLayoutCheck();
        }
    }
    // In one go, so nothing is painted in between: everything shown and the controls taken down,
    // then built again and the cards judged by the new settings
    removeUI();
    buildUI();
    removeWatchedAndAddButton();
    processSections();
    // our own changes
    feedObserver.takeRecords();
    notifySettingsApplied();
}

// "Settings synced and applied.", on a feed page the user can see
function notifySettingsApplied() {
    if (document.visibilityState === "visible") {
        showSettingsUpdatedNotification();
    }
}

// The watch history changed in another tab, on another device or was cleared from the settings page
watchHistoryReloadedCallbacks.push(function () {
    try {
        // not on a page being left: its hidden cards stay hidden until the next page is there
        if (feedObserver && !navigatingAway) {
            showNoLongerWatchedCards();
        }
    } catch (e) {
        logError(e);
    }
});

// The exception list changed (here, in another tab or on another device): re-apply the filters
// while the feed is being handled
channelExceptionsChangedCallbacks.push(function () {
    if (feedObserver) {
        applyChannelExceptions();
    }
});

// pageContext.js tagged cards with their channel's id: cards hidden before it did may belong to a
// channel on the list by id. Not on a channel page, whose cards all belong to the page's channel.
// Once per frame: the page-world observer can send several of these while one batch renders.
let cardChannelsFrame = null;
document.addEventListener("ybs-card-channels", function () {
    if (cardChannelsFrame != null || !feedObserver || !hasIdOnlyChannelExceptions() || getCurrentChannel()) {
        return;
    }
    cardChannelsFrame = window.requestAnimationFrame(function () {
        cardChannelsFrame = null;
        try {
            showNewlyExemptCards();
        } catch (e) {
            logError(e);
        }
    });
});

// pageContext.js tagged <html> with the channel page's channel, read from YouTube's data
document.addEventListener("ybs-page-channel", function () {
    if (feedObserver) {
        pageChannelChanged();
    }
});

function stopSubs() {
    log("Stopping subs page behaviour");
    subsRun++;
    subsStarted = false;
    feedStoppedBySettings = false;

    stopLayoutCheck();
    removeLayoutWarning();
    removeUI();
    closeMarkAllNotice();
    window.clearInterval(intervalId);
    if (feedObserver) {
        feedObserver.disconnect();
        feedObserver = null;
    }
    if (feedSectionsFrame != null) {
        window.cancelAnimationFrame(feedSectionsFrame);
        feedSectionsFrame = null;
    }
}
