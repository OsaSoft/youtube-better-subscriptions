// Every text the toolbar popup shows, in one place for translation (#309). {n} is a number.
const POPUP_STRINGS = Object.freeze({
    documentTitle: "Better Subscriptions for YouTube",
    title: "Better Subscriptions",

    hiddenHeading: "Hidden on this page",
    pageHeading: "This page",
    totalLabel: "Total hidden",
    countsLabel: "Hidden videos by reason",
    reasons: Object.freeze({
        "watched": "Watched",
        "shorts": "Shorts",
        "premiere": "Premieres",
        "live": "Live streams",
        "members-only": "Members only",
        "collab": "Collabs (unsubscribed)",
        "duration-shorter": "Shorter than {n} min",
        "duration-longer": "Longer than {n} min",
        "title-pattern": "Title patterns",
    }),
    durationShorter: "Too short",
    durationLonger: "Too long",

    nothingHidden: "Nothing hidden on this page right now.",
    notYouTube: "Better Subscriptions works on YouTube. Open YouTube in this tab to see what it hides.",
    reloadTab: "Reload this YouTube tab so the extension can see it.",
    loading: "This page is still loading. Open the popup again in a moment.",
    watchRecorded: "This video is recorded as watched. Nothing is hidden on video pages.",
    watchNotRecorded: "Nothing is hidden on video pages.",
    shortRecorded: "This Short is recorded as watched. Nothing is hidden on Shorts pages.",
    shortNotRecorded: "Nothing is hidden on Shorts pages.",
    turnedOff: Object.freeze({
        "home": "Hiding videos on the home page is turned off in settings.",
        "channel": "Hiding videos on channel pages is turned off in settings.",
        "playlist": "Hiding videos on playlist pages is turned off in settings.",
    }),
    inactive: "Not filtering videos here. Better Subscriptions works on your subscriptions feed, and on the home, channel and playlist pages when turned on in settings.",
    error: "Couldn't read this page. Try reloading the tab.",

    hideWatched: "Hide watched",
    hideWatchedDescription: "Same as the switch on the page",

    historyHeading: "Watch history",
    storedLabel: "Watched videos stored",
    syncLabel: "Sync",
    inSync: "In sync",
    notSynced: "{n} not synced yet",
    notSyncedQuota: "{n} not synced: storage full",
    unavailable: "Unavailable",

    openSettings: "Open settings",
});
