// Every text the toolbar popup shows, in one place, in the browser's language (#309). The texts
// with a number are built where they're used: popup_reasonShorter/Longer, popup_notSynced(Quota).
const POPUP_STRINGS = Object.freeze({
    documentTitle: msg("popup_documentTitle"),
    title: msg("popup_title"),

    hiddenHeading: msg("popup_hiddenHeading"),
    pageHeading: msg("popup_pageHeading"),
    totalLabel: msg("popup_totalLabel"),
    countsLabel: msg("popup_countsLabel"),
    reasons: Object.freeze({
        "watched": msg("popup_reasonWatched"),
        "shorts": msg("popup_reasonShorts"),
        "premiere": msg("popup_reasonPremiere"),
        "live": msg("popup_reasonLive"),
        "members-only": msg("popup_reasonMembersOnly"),
        "collab": msg("popup_reasonCollab"),
        "title-pattern": msg("popup_reasonTitlePattern"),
    }),
    durationShorter: msg("popup_durationShorter"),
    durationLonger: msg("popup_durationLonger"),

    nothingHidden: msg("popup_nothingHidden"),
    notYouTube: msg("popup_notYouTube"),
    reloadTab: msg("popup_reloadTab"),
    loading: msg("popup_loading"),
    watchRecorded: msg("popup_watchRecorded"),
    watchNotRecorded: msg("popup_watchNotRecorded"),
    shortRecorded: msg("popup_shortRecorded"),
    shortNotRecorded: msg("popup_shortNotRecorded"),
    turnedOff: Object.freeze({
        "home": msg("popup_turnedOffHome"),
        "channel": msg("popup_turnedOffChannel"),
        "playlist": msg("popup_turnedOffPlaylist"),
    }),
    inactive: msg("popup_inactive"),
    error: msg("popup_error"),

    hideWatched: msg("popup_hideWatched"),
    hideWatchedDescription: msg("popup_hideWatchedDescription"),

    historyHeading: msg("popup_historyHeading"),
    storedLabel: msg("popup_storedLabel"),
    syncLabel: msg("popup_syncLabel"),
    inSync: msg("popup_inSync"),
    syncFailed: msg("popup_syncFailed"),
    unavailable: msg("popup_unavailable"),

    openSettings: msg("popup_openSettings"),
});
