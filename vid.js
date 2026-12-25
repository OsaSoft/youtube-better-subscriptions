// The watch page (/watch?v=<id>) and a playing Short (/shorts/<id>) store their video as watched.
// route: the page as parseRoute() (route.js) reads it; nothing is stored for any other page.
function onVideoPage(route = getCurrentRoute()) {
    storeOpenVideo(route, "video");
}

function onShortPage(route = getCurrentRoute()) {
    storeOpenVideo(route, "short");
}

function storeOpenVideo(route, kind) {
    if (!settings["settings.hide.watched.auto.store"] || !route.supported || route.kind !== kind) {
        return;
    }

    log("Marking " + kind + " " + route.videoId + " as watched from its page");
    watchVideo(route.videoId);
    syncWatchedVideos();
}
