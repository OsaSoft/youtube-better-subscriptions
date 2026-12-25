function onVideoPage() {
    let videoId = new URL(window.location.href).searchParams.get("v");
    if (!videoId) return;
    autoStoreWatched(videoId, () => new URL(window.location.href).searchParams.get("v"), "video");
}

function onShortPage() {
    let videoId = getCurrentPage().split('/')[2];
    if (!videoId) return;
    autoStoreWatched(videoId, () => getCurrentPage().split('/')[2], "short");
}

// Stores the open video as watched if "auto-store" is on in the saved settings, not a stale cache
// (settingsReady), and the page still plays it by then
async function autoStoreWatched(videoId, currentVideoId, kind) {
    try {
        await settingsReady;
        if (!settings["settings.hide.watched.auto.store"] || currentVideoId() !== videoId) {
            return;
        }
        log("Marking " + kind + " " + videoId + " as watched from " + kind + " page");
        watchVideo(videoId);
        syncWatchedVideos();
    } catch (e) {
        logError(e);
    }
}
