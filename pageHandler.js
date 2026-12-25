settingsLoadedCallbacks.push(initExtension);

function initExtension() {
    let pageChangeTimeout = null;
    // The identity (key, see parseRoute in route.js) of the page handled last, or null to handle the
    // next one whatever it is. Another video, list or path is another page; a timestamp or the
    // playlist a video plays from is not.
    let lastHandledPage = null;
    // a navigation that starts gets this long to finish before the page counts as never left
    const ABORTED_NAVIGATION_MS = 5000;
    let abortedNavigationTimeout = null;
    let pageBeforeNavigation = null;

    // Debounced page change handler - delays processing to allow URL to update
    // during SPA navigation before we check which page we're on (fixes #180)
    function schedulePageChange() {
        clearTimeout(abortedNavigationTimeout);
        clearTimeout(pageChangeTimeout);
        pageChangeTimeout = setTimeout(handlePageChange, 100);
    }

    async function handlePageChange() {
        let route = getCurrentRoute();
        let page = route.key;

        // Skip if page hasn't actually changed (avoids duplicate processing)
        if (page === lastHandledPage) {
            log("Page change event fired but page unchanged, skipping: " + page);
            return;
        }
        lastHandledPage = page;

        log("Page was changed to " + page);

        //unload old page
        stopSubs();

        try {
            //handle new page
            if (route.kind === "video") {
                onVideoPage(route);
            } else if (route.kind === "short") {
                onShortPage(route);
            } else if (isFeedKindTurnedOn(route.kind, settings)) {
                // subscriptions, home, channel (Videos, Live) and playlist pages
                await initSubs();
            }
        } catch (e) {
            logError(e)
        }
    }

    function initPageHandler() {
        // Take the header controls and the floating stop-loading button down as soon as YouTube
        // starts navigating, so they don't stay over the next page until navigation finishes. Only
        // those: a full stopSubs() here would reveal the hidden videos of the feed being left.
        // Forget the handled page so a navigation back to the same page rebuilds it.
        // If the navigation never finishes and we're still on the same page, put the controls back.
        document.addEventListener('yt-navigate-start', () => {
            let startPage = getCurrentRoute().key;
            // a second start before the first finished keeps the page handled before the first
            if (lastHandledPage !== null) {
                pageBeforeNavigation = lastHandledPage;
            }
            removeControlsOnNavigateStart();
            lastHandledPage = null;
            // a page change still waiting to be handled belongs to the page being left: handling it
            // now would rebuild that page and make the finish of this navigation look like a repeat
            clearTimeout(pageChangeTimeout);

            clearTimeout(abortedNavigationTimeout);
            abortedNavigationTimeout = setTimeout(() => {
                if (getCurrentRoute().key !== startPage || lastHandledPage !== null) {
                    return;
                }
                log("Navigation didn't finish, restoring " + startPage);
                if (pageBeforeNavigation === startPage) {
                    lastHandledPage = startPage;
                    restoreControlsAfterAbortedNavigation();
                } else {
                    // the page the controls were built for isn't this one: handle it from scratch
                    handlePageChange();
                }
            }, ABORTED_NAVIGATION_MS);
        });

        // A navigation finished: the new page is handled (or, with the same identity, skipped)
        document.addEventListener('yt-navigate-finish', schedulePageChange);

        // A second trigger where YouTube has its progress bar (old layout): the debounce and the
        // page's identity keep the two from handling a page twice
        let pageLoader = document.querySelector("yt-page-navigation-progress");
        if (pageLoader != null) {
            log("Found page loader (old layout)");

            let pageChangeObserver = new MutationObserver((mutations) => {
                mutations.forEach((mutationRecord) => {
                    //is page fully loaded?
                    if (mutationRecord.target.getAttribute("aria-valuenow") === "100") {
                        schedulePageChange();
                    }
                });
            });

            //observe when the page loader becomes visible or hidden
            pageChangeObserver.observe(pageLoader, {attributes: true, attributeFilter: ['hidden']});
        }

        // Handle initial page load regardless of method
        handlePageChange();
    }

    // another YouTube site (music., studio., …): nothing to do on any of its pages
    if (!getCurrentRoute().supported) {
        log("Not a page the extension works on: " + window.location.hostname);
        return;
    }

    log("Initializing...");
    initPageHandler();
}
