/**
 * Helper to load source files into the test environment
 * Handles the global function/variable declarations used in the browser extension
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

/**
 * Load a source file and execute it in a context that exposes functions globally
 * @param {string|string[]} filename - Name of the file in the project root or relative path, or
 * several files to run in the same context, in order
 * @param {object} additionalContext - Extra variables to provide to the script
 * @returns {object} - The context with all declared functions/variables
 */
function loadSource(filename, additionalContext = {}) {
    const projectRoot = path.join(__dirname, '../..');

    // Create context with node globals and our test globals
    const context = {
        ...global,
        console,
        document,
        window,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Date,
        Promise,
        JSON,
        Object,
        Array,
        Error,
        ReferenceError,
        ...additionalContext
    };

    vm.createContext(context);
    for (const file of [].concat(filename)) {
        const filePath = path.join(projectRoot, file);
        vm.runInContext(fs.readFileSync(filePath, 'utf8'), context, { filename: filePath });
    }

    return context;
}

/**
 * Read a top-level const, let or class of a loaded script. Those are lexical bindings of the vm
 * context, not properties of the context object, so context.NAME is undefined (or whatever global
 * of that name was copied into the context). A let is read as it is now: later reassignments in the
 * script don't reach the copy, so read it again with this when a test needs its current value.
 * @param {object} context - A context returned by loadSource() or created with vm.createContext()
 * @param {string} name - The binding's name
 */
function readBinding(context, name) {
    return vm.runInContext(name, context);
}

/**
 * Load util.js and expose its functions globally
 */
function loadUtil() {
    const context = loadSource('util.js', {
        settings: global.settings || {}
    });

    global.LOG_HEADER = readBinding(context, 'LOG_HEADER');
    global.LOG_LEVEL = readBinding(context, 'LOG_LEVEL');
    global.getLogLevel = context.getLogLevel;
    global.log = context.log;
    global.logDebug = context.logDebug;
    global.logWarn = context.logWarn;
    global.logError = context.logError;
    global.prepareMessage = context.prepareMessage;
    global.download = context.download;
    global.isRendered = context.isRendered;
    global.getI18nApi = context.getI18nApi;
    global.msg = context.msg;
    global.msgCount = context.msgCount;
    global.uiLocale = context.uiLocale;
    global.formatNumber = context.formatNumber;
    global.formatList = context.formatList;
    global.isUiLanguage = context.isUiLanguage;
    global.setUiCatalogs = context.setUiCatalogs;
    global.uiCatalogFiles = context.uiCatalogFiles;
    global.UI_LANGUAGES = readBinding(context, 'UI_LANGUAGES');
    global.isExtensionPage = context.isExtensionPage;
    global.pageUiLanguage = context.pageUiLanguage;
    global.followUiLanguage = context.followUiLanguage;

    return context;
}

/**
 * Load common.js with dependencies (historyCore.js in the same context)
 */
function loadCommon() {
    // Ensure util is loaded first
    if (!global.log) {
        loadUtil();
    }

    const context = loadSource(['historyCore.js', 'common.js'], {
        settings: global.settings,
        log: global.log,
        logDebug: global.logDebug,
        logWarn: global.logWarn,
        logError: global.logError,
        browser: global.browser,
        chrome: global.chrome
    });

    global.PREFIX = readBinding(context, 'PREFIX');
    global.DEFAULT_SETTINGS = readBinding(context, 'DEFAULT_SETTINGS');
    global.SETTINGS_KEY = readBinding(context, 'SETTINGS_KEY');
    global.SETTINGS_LOCAL_KEY = readBinding(context, 'SETTINGS_LOCAL_KEY');
    global.VIDEO_WATCH_KEY = readBinding(context, 'VIDEO_WATCH_KEY');
    global.SYNC_FORMAT_VERSION = readBinding(context, 'SYNC_FORMAT_VERSION');
    global.SYNC_META_KEY = readBinding(context, 'SYNC_META_KEY');
    global.CLEAR_SENTINEL_KEY = readBinding(context, 'CLEAR_SENTINEL_KEY');
    global.utf8ByteLength = context.utf8ByteLength;
    global.syncItemBytes = context.syncItemBytes;
    global.brwsr = readBinding(context, 'brwsr');
    global.watchedVideos = readBinding(context, 'watchedVideos');
    global.syncStorageGet = context.syncStorageGet;
    global.storageGetStrict = context.storageGetStrict;
    global.storageSetStrict = context.storageSetStrict;
    global.saveVideoOperation = context.saveVideoOperation;
    global.watchVideo = context.watchVideo;
    global.unwatchVideo = context.unwatchVideo;
    global.loadWatchedVideos = context.loadWatchedVideos;
    global.watchHistoryReloadedCallbacks = readBinding(context, 'watchHistoryReloadedCallbacks');
    global.getCurrentPage = context.getCurrentPage;
    global.isSubscriptionsPage = context.isSubscriptionsPage;
    global.encodeTimestamp = context.encodeTimestamp;
    global.decodeTimestamp = context.decodeTimestamp;
    global.packSyncEntry = context.packSyncEntry;
    global.unpackSyncEntry = context.unpackSyncEntry;
    global.MAX_TITLE_PATTERNS_BYTES = readBinding(context, 'MAX_TITLE_PATTERNS_BYTES');
    global.SYNC_RESERVED_BYTES = readBinding(context, 'SYNC_RESERVED_BYTES');
    global.parseTitlePatterns = context.parseTitlePatterns;
    global.getTitlePatternsBytes = context.getTitlePatternsBytes;
    global.getTitlePatterns = context.getTitlePatterns;
    global.matchesTitlePattern = context.matchesTitlePattern;

    return context;
}

// The title pattern matcher (#70) from common.js, for scripts tested without loadCommon(): loaded in
// a context of its own so it doesn't replace the globals loadCommon() sets (brwsr, watchedVideos)
// Loaded once per test file: each load of common.js adds a storage listener to the shared mock.
let titlePatternMatcher = null;
function loadTitlePatternMatcher() {
    if (titlePatternMatcher) {
        return titlePatternMatcher;
    }
    if (!global.log) {
        loadUtil();
    }
    titlePatternMatcher = loadSource(['historyCore.js', 'common.js'], {
        settings: global.settings,
        log: global.log,
        logDebug: global.logDebug,
        logWarn: global.logWarn,
        logError: global.logError,
        browser: global.browser,
        chrome: global.chrome
    }).matchesTitlePattern;
    return titlePatternMatcher;
}

/**
 * Load the background's history writer (historyCore.js and pages/historyWriter.js in one context)
 * against the current browser mock. Its functions are the context's, e.g. await writer.runPass().
 */
function loadHistoryWriter() {
    return loadSource(['historyCore.js', 'pages/historyWriter.js'], { browser: global.browser, chrome: global.chrome });
}

const CHANNEL_EXCEPTIONS_EXPORTS = [
    'normalizeHandle', 'normalizeChannelId', 'channelFromPath', 'channelFromHref', 'parseChannelInput',
    'formatChannelException', 'parseChannelException', 'normalizeChannelExceptions', 'sameChannel',
    'findChannelExceptionIndex', 'isChannelInExceptions', 'addChannelException', 'removeChannelException',
    'isChannelExempt', 'hasChannelExceptions', 'getCurrentChannel', 'loadChannelExceptions',
    'saveChannelExceptions', 'updateChannelExceptions', 'makeChannel', 'mergeChannels',
    'completeChannelException', 'channelPagePrefix', 'getChannelExceptionsBytes', 'hasIdOnlyChannelExceptions',
];

/**
 * Load channelExceptions.js (it registers a storage listener on the current browser mock) and expose
 * its functions globally. The scripts loaded after it see them, as in the extension.
 */
function loadChannelExceptionsSource() {
    if (!global.log) {
        loadUtil();
    }

    const context = loadSource(['historyCore.js', 'channelExceptions.js'], {
        log: global.log,
        logDebug: global.logDebug,
        logWarn: global.logWarn,
        logError: global.logError,
        brwsr: global.brwsr,
        URL: window.URL,
    });

    for (const name of CHANNEL_EXCEPTIONS_EXPORTS) {
        global[name] = context[name];
    }
    global.CHANNEL_EXCEPTIONS_KEY = readBinding(context, 'CHANNEL_EXCEPTIONS_KEY');
    global.MAX_CHANNEL_EXCEPTIONS = readBinding(context, 'MAX_CHANNEL_EXCEPTIONS');
    global.MAX_CHANNEL_EXCEPTIONS_BYTES = readBinding(context, 'MAX_CHANNEL_EXCEPTIONS_BYTES');
    global.channelExceptionsChangedCallbacks = readBinding(context, 'channelExceptionsChangedCallbacks');
    global.channelExceptionsBrwsr = global.brwsr;

    return context;
}

// Loads channelExceptions.js unless it's already loaded against this test's browser mock
function ensureChannelExceptions() {
    if (!global.getCurrentChannel || global.channelExceptionsBrwsr !== global.brwsr) {
        loadChannelExceptionsSource();
    }
}

/**
 * Load queries.js
 */
function loadQueries() {
    const context = loadSource('queries.js', {
        HIDDEN_CLASS: global.HIDDEN_CLASS
    });

    global.vidQuery = context.vidQuery;
    global.playlistVideoQuery = context.playlistVideoQuery;
    global.hiddenVideoQuery = context.hiddenVideoQuery;
    global.isPlaylistSection = context.isPlaylistSection;
    global.isOnInactivePage = context.isOnInactivePage;
    global.sectionsQuery = context.sectionsQuery;
    global.sectionTitleQuery = context.sectionTitleQuery;
    global.sectionDismissableQuery = context.sectionDismissableQuery;
    global.sectionContentsQuery = context.sectionContentsQuery;

    return context;
}

/**
 * Load Video.js with dependencies
 */
function loadVideo() {
    if (!global.log) {
        loadUtil();
    }
    ensureChannelExceptions();

    const context = loadSource('videos/Video.js', {
        settings: global.settings,
        log: global.log,
        logDebug: global.logDebug,
        logWarn: global.logWarn,
        logError: global.logError,
        watchedVideos: global.watchedVideos,
        METADATA_LINE: global.METADATA_LINE,
        MARK_WATCHED_BTN: global.MARK_WATCHED_BTN,
        MARK_UNWATCHED_BTN: global.MARK_UNWATCHED_BTN,
        HIDDEN_CLASS: global.HIDDEN_CLASS,
        hidden: global.hidden,
        hideWatched: global.hideWatched,
        hidePremieres: global.hidePremieres,
        hideShorts: global.hideShorts,
        hideLives: global.hideLives,
        hideMembersOnly: global.hideMembersOnly,
        hideCollabsUnsubscribed: global.hideCollabsUnsubscribed,
        isSubscribedToChannel: global.isSubscribedToChannel || (() => true),
        getCurrentPage: global.getCurrentPage || (() => ''),
        isSubscriptionsPage: global.isSubscriptionsPage || (() => false),
        watchVideo: global.watchVideo,
        unwatchVideo: global.unwatchVideo,
        processSections: global.processSections,
        buildMarkWatchedButton: global.buildMarkWatchedButton,
        changeMarkWatchedToMarkUnwatched: global.changeMarkWatchedToMarkUnwatched,
        matchesTitlePattern: global.matchesTitlePattern || loadTitlePatternMatcher()
    });

    global.getVideoIdFromUrl = context.getVideoIdFromUrl;
    global.getVideoTitle = context.getVideoTitle;
    global.getVideoUrl = context.getVideoUrl;
    global.isVideoRendered = context.isVideoRendered;
    global.replaceMarkButton = context.replaceMarkButton;
    global.getVideoId = context.getVideoId;
    global.getVideoDuration = context.getVideoDuration;
    global.parseDurationSeconds = context.parseDurationSeconds;
    global.isLivestream = context.isLivestream;
    global.isMembersOnly = context.isMembersOnly;
    global.getPosterChannelId = context.getPosterChannelId;
    global.changeMarkWatchedToMarkUnwatched = context.changeMarkWatchedToMarkUnwatched;
    global.Video = readBinding(context, 'Video');

    return context;
}

/**
 * Load SubscriptionsVideo.js with dependencies.
 * Loads both Video.js and SubscriptionsVideo.js in the same VM context
 * to avoid cross-context class inheritance issues.
 */
function loadSubscriptionsVideo() {
    if (!global.log) {
        loadUtil();
    }
    ensureChannelExceptions();

    const projectRoot = path.join(__dirname, '../..');
    const videoCode = fs.readFileSync(path.join(projectRoot, 'videos/Video.js'), 'utf8');
    const subsVideoCode = fs.readFileSync(path.join(projectRoot, 'videos/SubscriptionsVideo.js'), 'utf8');

    const context = {
        ...global,
        console,
        document,
        window,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Date,
        Promise,
        JSON,
        Object,
        Array,
        Error,
        ReferenceError,
        Node,
        settings: global.settings,
        log: global.log,
        logDebug: global.logDebug,
        logWarn: global.logWarn,
        logError: global.logError,
        watchedVideos: global.watchedVideos,
        METADATA_LINE: global.METADATA_LINE,
        MARK_WATCHED_BTN: global.MARK_WATCHED_BTN,
        MARK_UNWATCHED_BTN: global.MARK_UNWATCHED_BTN,
        HIDDEN_CLASS: global.HIDDEN_CLASS,
        hidden: global.hidden,
        hideWatched: global.hideWatched,
        hidePremieres: global.hidePremieres,
        hideShorts: global.hideShorts,
        hideLives: global.hideLives,
        hideMembersOnly: global.hideMembersOnly,
        hideCollabsUnsubscribed: global.hideCollabsUnsubscribed,
        isSubscribedToChannel: global.isSubscribedToChannel || (() => true),
        getCurrentPage: global.getCurrentPage || (() => ''),
        isSubscriptionsPage: global.isSubscriptionsPage || (() => false),
        watchVideo: global.watchVideo,
        unwatchVideo: global.unwatchVideo,
        processSections: global.processSections,
        buildMarkWatchedButton: global.buildMarkWatchedButton,
        changeMarkWatchedToMarkUnwatched: global.changeMarkWatchedToMarkUnwatched,
        getVideoId: global.getVideoId,
        matchesTitlePattern: global.matchesTitlePattern || loadTitlePatternMatcher()
    };

    vm.createContext(context);
    vm.runInContext(videoCode, context, { filename: path.join(projectRoot, 'videos/Video.js') });
    vm.runInContext(subsVideoCode, context, { filename: path.join(projectRoot, 'videos/SubscriptionsVideo.js') });

    // Create factory function inside the VM context to avoid cross-realm prototype issues
    vm.runInContext(
        'function createSubscriptionVideo(elem) { return new SubscriptionVideo(elem); }',
        context
    );

    // Export Video.js globals
    global.getVideoIdFromUrl = context.getVideoIdFromUrl;
    global.getVideoUrl = context.getVideoUrl;
    global.isVideoRendered = context.isVideoRendered;
    global.replaceMarkButton = context.replaceMarkButton;
    global.getVideoId = context.getVideoId;
    global.getVideoDuration = context.getVideoDuration;
    global.isLivestream = context.isLivestream;
    global.isMembersOnly = context.isMembersOnly;
    global.getPosterChannelId = context.getPosterChannelId;
    global.changeMarkWatchedToMarkUnwatched = context.changeMarkWatchedToMarkUnwatched;
    global.Video = readBinding(context, 'Video');
    global.SubscriptionVideo = readBinding(context, 'SubscriptionVideo');
    global.createSubscriptionVideo = context.createSubscriptionVideo;

    return context;
}

/**
 * Load settingsLoader.js (without auto-calling loadSettings)
 */
function loadSettingsLoader(autoLoad = false) {
    if (!global.log) {
        loadUtil();
    }

    const projectRoot = path.join(__dirname, '../..');
    const filePath = path.join(projectRoot, 'settingsLoader.js');
    let code = fs.readFileSync(filePath, 'utf8');

    if (!autoLoad) {
        // Remove the auto-call to loadSettings at the end
        code = code.replace(/^loadSettings\(\);$/m, '// loadSettings(); - disabled for tests');
    }

    const context = {
        ...global,
        console,
        document,
        window,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Date,
        Promise,
        JSON,
        Object,
        Array,
        requestAnimationFrame: (cb) => setTimeout(cb, 0),
        settings: global.settings,
        DEFAULT_SETTINGS: global.DEFAULT_SETTINGS,
        SETTINGS_KEY: global.SETTINGS_KEY,
        SETTINGS_LOCAL_KEY: global.SETTINGS_LOCAL_KEY,
        PREFIX: global.PREFIX,
        brwsr: global.brwsr || global.browser,
        log: global.log,
        logDebug: global.logDebug,
        logWarn: global.logWarn,
        logError: global.logError,
    };

    vm.createContext(context);
    vm.runInContext(code, context, { filename: filePath });

    global.settings = readBinding(context, 'settings');
    global.settingsLoadedCallbacks = readBinding(context, 'settingsLoadedCallbacks');
    global.settingsLoaded = readBinding(context, 'settingsLoaded');
    global.migrateSettings = context.migrateSettings;
    global.changedSettingKeys = context.changedSettingKeys;
    global.settingsChangedCallbacks = readBinding(context, 'settingsChangedCallbacks');
    global.settingsReady = readBinding(context, 'settingsReady');
    global.showSettingsUpdatedNotification = context.showSettingsUpdatedNotification;
    global.loadSettings = context.loadSettings;

    return context;
}

/**
 * Load subs-ui.js with dependencies
 */
function loadSubsUI() {
    if (!global.log) {
        loadUtil();
    }
    if (!global.vidQuery) {
        loadQueries();
    }
    if (!global.SubscriptionVideo) {
        loadSubscriptionsVideo();
    }
    ensureChannelExceptions();

    const context = loadSource('subs-ui.js', {
        settings: global.settings,
        log: global.log,
        logDebug: global.logDebug,
        logWarn: global.logWarn,
        logError: global.logError,
        PREFIX: global.PREFIX,
        HIDDEN_CLASS: global.HIDDEN_CLASS,
        METADATA_LINE: global.METADATA_LINE,
        MARK_WATCHED_BTN: global.MARK_WATCHED_BTN,
        MARK_UNWATCHED_BTN: global.MARK_UNWATCHED_BTN,
        HIDE_WATCHED_TOGGLE: global.HIDE_WATCHED_TOGGLE,
        HIDE_WATCHED_LABEL: global.HIDE_WATCHED_LABEL,
        MARK_ALL_WATCHED_BTN: global.MARK_ALL_WATCHED_BTN,
        SETTINGS_BTN: global.SETTINGS_BTN,
        brwsr: global.brwsr || global.browser,
        hidden: global.hidden,
        hideWatched: global.hideWatched,
        SubscriptionVideo: global.SubscriptionVideo,
        sectionsQuery: global.sectionsQuery,
        sectionTitleQuery: global.sectionTitleQuery,
        sectionDismissableQuery: global.sectionDismissableQuery,
        sectionContentsQuery: global.sectionContentsQuery,
        vidQuery: global.vidQuery,
        markAllAsWatched: global.markAllAsWatched,
        hideWatchedChanged: global.hideWatchedChanged,
        collapseSectionChanged: global.collapseSectionChanged,
        loadMoreVideos: global.loadMoreVideos,
        getCurrentPage: global.getCurrentPage,
        isSubscriptionsPage: global.isSubscriptionsPage,
        isRendered: global.isRendered,
        hideMostRelevant: global.hideMostRelevant,
        DEFAULT_SETTINGS: global.DEFAULT_SETTINGS,
        MutationObserver: global.MutationObserver
    });

    global.COLLAPSE_CLASS = readBinding(context, 'COLLAPSE_CLASS');
    global.STOP_LOADING_ATTR = readBinding(context, 'STOP_LOADING_ATTR');
    global.loadStopLoadingOlder = context.loadStopLoadingOlder;
    global.addStopLoadingButton = context.addStopLoadingButton;
    global.isLoadingOlderStopped = context.isLoadingOlderStopped;
    global.buildMarkWatchedButton = context.buildMarkWatchedButton;
    global.processSections = context.processSections;
    global.removeWatchedAndAddButton = context.removeWatchedAndAddButton;
    global.processRenderedVideo = context.processRenderedVideo;
    global.buildUI = context.buildUI;
    global.removeUI = context.removeUI;
    global.showWatched = context.showWatched;
    global.applyChannelExceptions = context.applyChannelExceptions;
    global.showNewlyExemptCards = context.showNewlyExemptCards;
    global.addChannelExceptionToggle = context.addChannelExceptionToggle;
    global.pageChannelChanged = context.pageChannelChanged;
    global.buildSvgIcon = context.buildSvgIcon;
    global.showMarkAllNotice = context.showMarkAllNotice;
    global.closeMarkAllNotice = context.closeMarkAllNotice;
    global.rejudgeCard = context.rejudgeCard;
    global.hiddenCardChanged = context.hiddenCardChanged;
    global.showNoLongerWatchedCards = context.showNoLongerWatchedCards;
    global.hideEmptyShelves = context.hideEmptyShelves;

    return context;
}

/**
 * Load layoutCheck.js (#307) with dependencies
 */
function loadLayoutCheck() {
    if (!global.log) {
        loadUtil();
    }
    if (!global.vidQuery) {
        loadQueries();
    }
    if (!global.getVideoId) {
        loadSubscriptionsVideo();
    }
    if (!global.buildSvgIcon) {
        loadSubsUI();
    }

    const context = loadSource('layoutCheck.js', {
        settings: global.settings,
        brwsr: global.brwsr || global.browser,
        URL,
        navigator,
        Set,
        String
    });

    for (const name of ['measureFeedLayout', 'startLayoutCheck', 'stopLayoutCheck', 'shouldShowLayoutWarning',
        'describeBrowser', 'buildLayoutIssueUrl', 'reportLayoutBreak', 'showLayoutWarning',
        'removeLayoutWarning', 'getLocalDay', 'getSubscriptionsFeedRoot']) {
        global[name] = context[name];
    }
    for (const name of ['LAYOUT_WARNING_STRINGS', 'LAYOUT_WARNING_ID', 'LAYOUT_WARNING_SHOWN_KEY',
        'LAYOUT_CHECK_INTERVAL_MS', 'LAYOUT_CHECK_MIN_VIDEOS', 'LAYOUT_CHECK_BROKEN_SAMPLES']) {
        global[name] = readBinding(context, name);
    }

    return context;
}

/**
 * Load subs.js with dependencies
 */
function loadSubs() {
    if (!global.log) {
        loadUtil();
    }
    if (!global.vidQuery) {
        loadQueries();
    }
    if (!global.SubscriptionVideo) {
        loadSubscriptionsVideo();
    }
    if (!global.buildUI) {
        loadSubsUI();
    }
    ensureChannelExceptions();

    const context = loadSource('subs.js', {
        settings: global.settings,
        log: global.log,
        logDebug: global.logDebug,
        logWarn: global.logWarn,
        logError: global.logError,
        vidQuery: global.vidQuery,
        playlistVideoQuery: global.playlistVideoQuery,
        SubscriptionVideo: global.SubscriptionVideo,
        loadWatchedVideos: global.loadWatchedVideos,
        buildUI: global.buildUI,
        removeUI: global.removeUI,
        removeWatchedAndAddButton: global.removeWatchedAndAddButton,
        processRenderedVideo: global.processRenderedVideo,
        MutationObserver: global.MutationObserver,
        processSections: global.processSections,
        loadMoreVideos: global.loadMoreVideos,
        isRendered: global.isRendered,
        getCurrentPage: global.getCurrentPage,
        HIDDEN_CLASS: global.HIDDEN_CLASS,
        sectionDismissableQuery: global.sectionDismissableQuery,
        sectionContentsQuery: global.sectionContentsQuery,
        isSubscriptionsPage: global.isSubscriptionsPage,
        loadStopLoadingOlder: global.loadStopLoadingOlder || (async () => {}),
        watchHistoryReloadedCallbacks: global.watchHistoryReloadedCallbacks || [],
        startLayoutCheck: global.startLayoutCheck || (() => {}),
        stopLayoutCheck: global.stopLayoutCheck || (() => {}),
        removeLayoutWarning: global.removeLayoutWarning || (() => {}),
        _injectPageContextScript: global._injectPageContextScript || (() => {}),
        STOP_LOADING_ATTR: global.STOP_LOADING_ATTR
    });

    global.isYouTubeWatched = context.isYouTubeWatched;
    global.initSubs = context.initSubs;
    global.stopSubs = context.stopSubs;
    global.hideWatched = readBinding(context, 'hideWatched');
    global.hidePremieres = readBinding(context, 'hidePremieres');
    global.hideShorts = readBinding(context, 'hideShorts');
    global.hideLives = readBinding(context, 'hideLives');
    global.hideMembersOnly = readBinding(context, 'hideMembersOnly');

    return context;
}

/**
 * Load the content scripts together into one context, where they share their top-level variables as in
 * the browser (watchedVideos, for example, is replaced when the history is reloaded). Without
 * settingsLoader.js and pageHandler.js: the settings are the ones given, and the test calls initSubs().
 * @param {object} settings
 * @returns {object} - The context; read top-level let/const bindings with readBinding()
 */
function loadContentScripts(settings) {
    const context = {
        console, document, window, location: window.location, navigator, settings, settingsLoaded: true,
        settingsChangedCallbacks: [], settingsReady: Promise.resolve(), settingsSyncSettled: true, pendingSettingsDeliveries: 0, settingsDelivery: Promise.resolve(),
        browser: global.browser, Event: window.Event, URL: window.URL, URLSearchParams: window.URLSearchParams,
        MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window),
        setTimeout, clearTimeout, setInterval, clearInterval, Date,
    };
    vm.createContext(context);
    for (const file of ['util.js', 'historyCore.js', 'common.js', 'channelExceptions.js', 'route.js', 'queries.js', 'subscriptionCache.js',
        'videos/Video.js', 'videos/SubscriptionsVideo.js', 'subs-ui.js', 'layoutCheck.js', 'subs.js', 'vid.js',
        'popupStatus.js']) {
        const filePath = path.join(__dirname, '../..', file);
        vm.runInContext(fs.readFileSync(filePath, 'utf8'), context, { filename: filePath });
    }
    return context;
}

module.exports = {
    loadSource,
    loadContentScripts,
    readBinding,
    loadUtil,
    loadCommon,
    loadHistoryWriter,
    loadChannelExceptionsSource,
    loadQueries,
    loadVideo,
    loadSubscriptionsVideo,
    loadSettingsLoader,
    loadSubsUI,
    loadLayoutCheck,
    loadSubs
};
