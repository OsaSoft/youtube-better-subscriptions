// The video id a card link names, or null (see parseCardLink in route.js)
function getVideoIdFromUrl(url) {
    return parseCardLink(url).videoId;
}

function getVideoUrl(item) {
    // Try old layout selector first
    let videoLink = item.querySelectorAll("a#video-title")[0];

    // Try new January 2026 lockupViewModel layout
    if (!videoLink) {
        // In the new layout, the main link is inside the lockup
        let lockupViewModel = item.querySelector("yt-lockup-view-model, lockup-view-model");
        if (lockupViewModel) {
            videoLink = lockupViewModel.querySelector("a");
        }
    }

    // Fallback to any link
    if (!videoLink) {
        videoLink = item.querySelectorAll("a")[0];
    }

    if (!videoLink) {
        return null;
    }

    let videoUrl = videoLink.getAttribute("href");

    if (videoUrl != null) {
        return videoUrl;
    } else {
        logDebug("Video URL is null - ad.");
        return null;
    }
}

function getVideoId(item) {
    return getVideoIdFromUrl(getVideoUrl(item));
}

// The video's title, or "" when the card hasn't rendered it yet. The lockup layouts (feed, home,
// channel, playlist rows, Shorts) put it in the title attribute of the heading (lockups) or of the
// link inside it (Shorts); the older layout in #video-title. Not the link's aria-label: YouTube
// appends the duration to it.
function getVideoTitle(item) {
    let heading = item.querySelector("h3[title]");
    if (heading && heading.getAttribute("title").trim()) {
        return heading.getAttribute("title").trim();
    }
    let link = item.querySelector("h3 a[title], #video-title");
    if (link) {
        return (link.getAttribute("title") || link.textContent || "").trim();
    }
    return "";
}

// Whether YouTube has finished building a card far enough to judge it: it has its link and, on
// lockup layouts, the metadata block with the title link in it.
function isVideoRendered(item) {
    let lockup = item.querySelector("yt-lockup-view-model, lockup-view-model");
    if (!lockup) {
        return item.querySelector("a[href]") != null;
    }
    let metadata = lockup.querySelector("yt-lockup-metadata-view-model, lockup-metadata-view-model");
    return metadata != null && metadata.querySelector("a[href]") != null;
}

function getBadgeDuration(item, badgeTextSelector) {
    // A card can have several badges (e.g. "Members only" before the duration), so check all of them
    for (const badgeText of item.containingDiv.querySelectorAll(badgeTextSelector)) {
        if (badgeText.textContent.includes(":")) {
            return badgeText.textContent;
        }
    }
    return null;
}

function getVideoDuration(item) {

    // Try old layout selector
    let duration = getBadgeDuration(item, ".ytBadgeShapeText");
    if (duration != null) {
        return duration;
    }

    // Try new lockupViewModel layout - duration badge is in thumbnail-badge-view-model
    let lockupViewModel = item.containingDiv.querySelector("yt-lockup-view-model, lockup-view-model");
    if (lockupViewModel) {
        let badgeViewModel = lockupViewModel.querySelector("thumbnail-badge-view-model");
        if (badgeViewModel) {
            let badgeText = badgeViewModel.textContent.trim();
            if (badgeText && badgeText.includes(":")) {
                return badgeText;
            }
        }
    }

    // Try older layout selector pre 2026-04
    return getBadgeDuration(item, ".yt-badge-shape__text");
}

// Seconds in a duration badge text ("0:45", "56:28", "1:29:19"), or null for anything else
// ("SHORTS", "LIVE", empty, not loaded yet)
function parseDurationSeconds(text) {
    if (typeof text !== "string") {
        return null;
    }
    let trimmed = text.trim();
    if (!/^\d+(:\d{2}){1,2}$/.test(trimmed)) {
        return null;
    }
    return trimmed.split(":").reduce((seconds, part) => seconds * 60 + parseInt(part, 10), 0);
}

// A duration filter's limit in minutes, or null when the filter is off or its value isn't a
// positive number (an empty, zero or negative value turns the filter off)
function durationFilterMinutes(enabledKey, minutesKey) {
    if (typeof settings === "undefined" || !settings || !settings[enabledKey]) {
        return null;
    }
    let minutes = Number(settings[minutesKey]);
    return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

function isLivestream(item) {
    // Check for LIVE badge using CSS class (language-independent)
    // ytBadgeShapeThumbnailLive since 2026-08, yt-badge-shape--thumbnail-live before
    let liveBadge = item.containingDiv.querySelector(".ytBadgeShapeThumbnailLive, .yt-badge-shape--thumbnail-live");
    return liveBadge != null;
}

function isMembersOnly(item) {
    // Check for membership badge using CSS class (language-independent)
    // ytBadgeShapeCommerce (metadata row badge) in the camelCase badge classes since 2026-08,
    // yt-badge-shape--membership before
    let memberBadge = item.containingDiv.querySelector(".ytBadgeShapeCommerce, .yt-badge-shape--membership");
    return memberBadge != null;
}

function getPosterChannelId(video) {
    // Return cached non-null ID
    if (video._posterChannelId !== undefined && video._posterChannelId !== null) {
        return video._posterChannelId;
    }

    // pageContext.js (running in page world) tags collab renderers with data-poster-channel-id, stamped
    // with the video it was read for: one read for another video isn't this one's
    const renderer = video.containingDiv.closest('ytd-rich-item-renderer');
    if (renderer && renderer.dataset.posterChannelId && renderer.dataset.posterChannelVideo === video.videoId) {
        video._posterChannelId = renderer.dataset.posterChannelId;
        return video._posterChannelId;
    }

    // Don't memoize absence - pageContext.js tags asynchronously, allow re-check
    return null;
}

// The channel pageContext.js read from the card's data (data-ybs-channel-*), if it was read for this
// video: YouTube may reuse a renderer for another one
function getTaggedVideoChannel(video) {
    const renderer = video.containingDiv.closest('ytd-rich-item-renderer');
    if (!renderer || !renderer.dataset.ybsChannelId || renderer.dataset.ybsChannelVideo !== video.videoId) {
        return null;
    }
    const fromUrl = channelFromHref(renderer.dataset.ybsChannelUrl || "");
    return makeChannel(renderer.dataset.ybsChannelId || null, fromUrl ? fromUrl.handle : null);
}

// Whether pageContext.js read this card's data (for this video) and found no channel in it
function isReadWithoutChannel(video) {
    const renderer = video.containingDiv.closest('ytd-rich-item-renderer');
    return Boolean(renderer && renderer.dataset.ybsChannelVideo === video.videoId && !renderer.dataset.ybsChannelId);
}

// The channel a card belongs to, for the channel exceptions (#280), as {id, handle} with what is
// known of each, or null while it isn't known (pageContext.js tags cards asynchronously). On a
// channel page that's the page's channel (its cards don't name it). Elsewhere the channel
// pageContext.js tagged, completed from the card's channel link; for a collab only the tagged
// uploader, as its first channel link may be a co-creator's.
function getVideoChannel(video) {
    let channel = getCurrentChannel();
    if (channel) {
        return channel;
    }

    let tagged = getTaggedVideoChannel(video);
    if (video.isCollaboration) {
        let posterChannelId = getPosterChannelId(video);
        return tagged || (posterChannelId ? {id: posterChannelId, handle: null} : null);
    }

    for (let link of video.containingDiv.querySelectorAll('a[href^="/@"], a[href^="/channel/"]')) {
        channel = channelFromHref(link.getAttribute("href"));
        if (channel) {
            return mergeChannels(channel, tagged);
        }
    }
    return tagged;
}

// Replaces the card's button, if it has one, by "Mark as watched" or (isMarkWatchedBtn false) "Mark as
// unwatched"
function replaceMarkButton(video, isMarkWatchedBtn) {
    // a card without a video id has no button (a click on one left from another video: see addButton)
    if (!video.videoId) {
        return;
    }
    let item = video.containingDiv;
    let metaDataLine = item.querySelector("#" + METADATA_LINE);
    if (metaDataLine != null) {
        let buttonParent = metaDataLine.parentNode;
        buttonParent.removeChild(metaDataLine);

        // Fade the element addButton() fades for a video that loads as watched, not the button's
        // own container, so the card looks the same straight after the click as after a reload.
        let fadeTarget = video.getFadeTarget() || item;
        buttonParent.appendChild(buildMarkWatchedButton(fadeTarget, item, video.videoId, isMarkWatchedBtn));
        buttonParent.dataset.ybsButtonVideo = video.videoId;
    }
}

function changeMarkWatchedToMarkUnwatched(video) {
    replaceMarkButton(video, false);
}

class Video {
    constructor(containingDiv) {
        this.containingDiv = containingDiv;
        let videoHref = getVideoUrl(containingDiv);
        let link = parseCardLink(videoHref);
        // null when the card's link names no video (an ad, a link to another page): such a card is
        // never watched, has no button and is never stored
        this.videoId = link.videoId;
        this.isStored = this.videoId ? watchedVideos['w' + this.videoId] : false;
        // the user marked it unwatched: what YouTube shows as watched doesn't override that
        this.isMarkedUnwatched = Boolean(this.videoId && watchedVideos['n' + this.videoId]);
        this.buttonId = this.isStored ? MARK_UNWATCHED_BTN : MARK_WATCHED_BTN;
        this.videoDuration = getVideoDuration(this);

        // Detect livestream first (language-independent via CSS class)
        this.isLivestream = isLivestream(this);
        logDebug("Checking video " + this.videoId + " for livestream: " + this.isLivestream);

        // Detect members-only content (language-independent via CSS class)
        this.isMembersOnly = isMembersOnly(this);
        logDebug("Checking video " + this.videoId + " for members-only: " + this.isMembersOnly);

        // a Short by its link's path (/shorts/<id>); an ad counts as one
        this.isShort = link.isShort;
        logDebug("Checking video " + this.videoId + " for short: " + this.isShort);

        // Only mark as premiere if no duration AND not a livestream AND not a short (shorts have no duration badge)
        logDebug("Checking video " + this.videoId + " for premiere: duration = " + this.videoDuration);
        if (this.videoDuration == null && !this.isLivestream && !this.isShort) {
            this.isPremiere = true;
        }

        this.isMix = link.isMix;
        logDebug("Checking video " + this.videoId + " for mix: " + this.isMix);

        this.isCollaboration = this.containingDiv.querySelector('yt-avatar-stack-view-model') !== null;
        this._posterChannelId = undefined; // lazy-loaded
    }

    hasButton() {
        throw Error("Subclasses must implement hasButton method");
    }

    addButton() {
        throw Error("Subclasses must implement addButton method");
    }

    getFadeTarget() {
        // Subclasses return the element faded when the video is watched; callers fall back to the item
        return null;
    }

    // The "Hide watched" rule alone, which needs nothing from the card beyond its link
    hidesAsWatched() {
        return Boolean(hideWatched && this.isStored && !this.isMix);
    }

    // With exceptions set, a card whose channel isn't known yet counts as exempt for now: it stays
    // visible and the next scan checks it again
    isFromExemptChannel() {
        if (!hasChannelExceptions()) {
            return false;
        }
        let channel = getVideoChannel(this);
        // not known yet: leave it visible until pageContext.js has read the card; read with no
        // channel (and no channel link): no exception can apply
        return channel === null ? !isReadWithoutChannel(this) : isChannelExempt(channel);
    }

    // "Hide videos shorter/longer than" (#69): only cards with a known duration; Shorts, live
    // streams, premieres and cards whose badge hasn't loaded yet are never hidden by it. A video
    // of exactly the limit stays visible.
    hidesByDuration() {
        return this.durationHideReason() !== null;
    }

    // Which duration filter hides the card: "duration-shorter", "duration-longer" or null
    durationHideReason() {
        if (this.isShort || this.isLivestream || this.isPremiere) {
            return null;
        }
        let seconds = parseDurationSeconds(this.videoDuration);
        if (seconds === null) {
            return null;
        }
        let shorterMinutes = durationFilterMinutes("settings.hide.duration.shorter", "settings.hide.duration.shorter.minutes");
        if (shorterMinutes !== null && seconds < shorterMinutes * 60) {
            return "duration-shorter";
        }
        let longerMinutes = durationFilterMinutes("settings.hide.duration.longer", "settings.hide.duration.longer.minutes");
        if (longerMinutes !== null && seconds > longerMinutes * 60) {
            return "duration-longer";
        }
        return null;
    }

    // "Hide videos by title" (#70): the title matches one of the patterns (one per line, regular
    // expressions, case-insensitive). Shorts and mixes included: a title is a title. A card whose
    // title hasn't rendered yet isn't hidden; the next scan checks it again.
    hidesByTitle() {
        let text = typeof settings !== "undefined" && settings ? settings["settings.hide.title.patterns"] : "";
        if (typeof text !== "string" || text.trim() === "") {
            return false;
        }
        return matchesTitlePattern(getVideoTitle(this.containingDiv), text);
    }

    // Which rule hides the card, the first that matches, or null when none does (#308: the toolbar
    // popup counts hidden cards by it): "watched", "shorts", "duration-shorter", "duration-longer",
    // "title-pattern", "collab", "premiere", "live" or "members-only". The exception never
    // overrides "Hide watched", Hide Shorts, the duration and title filters or the collab filter.
    hideReason() {
        if (this.hidesAsWatched()) {
            return "watched";
        }
        if (hideShorts && this.isShort) {
            return "shorts";
        }
        let durationReason = this.durationHideReason();
        if (durationReason !== null) {
            return durationReason;
        }
        if (this.hidesByTitle()) {
            return "title-pattern";
        }
        if (hideCollabsUnsubscribed && this.isCollaboration && isSubscriptionsPage() && !isSubscribedToChannel(getPosterChannelId(this))) {
            return "collab";
        }
        let channelReason = this.channelFilterReason();
        if (channelReason !== null && !this.isFromExemptChannel()) {
            return channelReason;
        }
        return null;
    }

    // Which of the filters a channel on the exception list skips (premieres, live streams,
    // members-only) matches the card, or null
    channelFilterReason() {
        // a card still rendering has no duration badge yet: not a premiere for that
        if (hidePremieres && this.isPremiere && isVideoRendered(this.containingDiv)) {
            return "premiere";
        }
        if (hideLives && this.isLivestream) {
            return "live";
        }
        if (hideMembersOnly && this.isMembersOnly) {
            return "members-only";
        }
        return null;
    }

    shouldHide() {
        return this.hideReason() !== null;
    }

    // Undone by unhideCard()
    hide() {
        // for the popup's counts (#308); every caller hides on a rule hideReason() checks
        this.containingDiv.dataset.ybsHiddenReason = this.hideReason() || "";
        // the video it was hidden for ("" for none): YouTube may reuse the card for another one
        this.containingDiv.dataset.ybsHiddenVideo = this.videoId || "";
        this.containingDiv.style.display = 'none';
        this.containingDiv.classList.add(HIDDEN_CLASS);
    }

    // options.sync false: the caller syncs once for the whole batch ("Mark all as watched")
    // A card without a video id: nothing happens (the scan applies the other filters to it)
    markWatched(options = {}) {
        if (!this.videoId) {
            return;
        }
        this.recordWatched(options);

        if (this.shouldHide()) {
            this.hide();
            processSections();
        }
    }

    // Stores the video as watched and swaps its button, without hiding the card
    recordWatched({sync = true} = {}) {
        if (!this.videoId) {
            return;
        }
        changeMarkWatchedToMarkUnwatched(this);

        this.isStored = true;
        this.buttonId = MARK_UNWATCHED_BTN;

        watchVideo(this.videoId);
        if (sync) {
            syncWatchedVideos();
        }
    }

    markUnwatched() {
        if (!this.videoId) {
            return;
        }
        unwatchVideo(this.videoId);

        syncWatchedVideos();
    }
}
