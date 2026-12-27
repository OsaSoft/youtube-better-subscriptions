// The watch page (/watch?v=<id>) and a playing Short (/shorts/<id>) store their video as watched.
// route: the page as parseRoute() (route.js) reads it; nothing is stored for any other page.
function onVideoPage(route = getCurrentRoute()) {
    return storeOpenVideo(route, "video");
}

function onShortPage(route = getCurrentRoute()) {
    return storeOpenVideo(route, "short");
}

// Only if "auto-store" is on in the saved settings, not in a stale cache (settingsReady), and the page
// still plays that video by then
async function storeOpenVideo(route, kind) {
    if (!route.supported || route.kind !== kind) {
        return;
    }
    try {
        await settingsReady;
        let current = getCurrentRoute();
        if (!settings["settings.hide.watched.auto.store"] || current.kind !== kind || current.videoId !== route.videoId) {
            return;
        }

        log("Marking " + kind + " " + route.videoId + " as watched from its page");
        watchVideo(route.videoId);
        syncWatchedVideos();
    } catch (e) {
        logError(e);
    }
}
