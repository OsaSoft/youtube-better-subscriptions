// Toolbar popup (#308): what the extension hides on the current tab and why, the Hide watched
// switch for that tab, and the watch history's sync status. The content script's popupStatus.js
// answers its messages.

// Rows in the order hideReason() checks the rules
const HIDE_REASON_ORDER = ["watched", "shorts", "duration-shorter", "duration-longer", "title-pattern",
    "collab", "premiere", "live", "members-only"];

// Promise-based extension API: Firefox's browser.*, Chrome's chrome.* (promises in MV3)
const popupApi = typeof browser !== "undefined" ? browser : chrome;

let targetTabId = null;

function isYouTubeUrl(url) {
    return typeof url === "string" && /^https?:\/\/([a-z0-9-]+\.)*youtube\.com(\/|$)/i.test(url);
}

function reasonLabel(reason, durationMinutes) {
    let label = POPUP_STRINGS.reasons[reason] || reason;
    if (reason === "duration-shorter" || reason === "duration-longer") {
        let minutes = durationMinutes && durationMinutes[reason === "duration-shorter" ? "shorter" : "longer"];
        if (minutes == null) {
            return reason === "duration-shorter" ? POPUP_STRINGS.durationShorter : POPUP_STRINGS.durationLonger;
        }
        return reason === "duration-shorter"
            ? msg("popup_reasonShorter", [formatNumber(minutes)])
            : msg("popup_reasonLonger", [formatNumber(minutes)]);
    }
    return label;
}

// What the "Hidden on this page" card shows for the tab: status is the content script's answer, or
// null when it didn't answer; isYouTube whether the tab is on YouTube.
// {heading, message, rows: [{reason, label, count}], total, showSwitch, hideWatched}
function buildPageView(status, isYouTube) {
    let view = {heading: POPUP_STRINGS.pageHeading, message: null, rows: [], total: null, showSwitch: false,
        hideWatched: false};

    if (!isYouTube) {
        view.message = POPUP_STRINGS.notYouTube;
        return view;
    }
    if (!status) {
        view.message = POPUP_STRINGS.reloadTab;
        return view;
    }

    switch (status.pageKind) {
        case "feed":
            view.heading = POPUP_STRINGS.hiddenHeading;
            break;
        case "loading":
            view.message = POPUP_STRINGS.loading;
            return view;
        case "watch":
            view.message = status.recordsWatched ? POPUP_STRINGS.watchRecorded : POPUP_STRINGS.watchNotRecorded;
            return view;
        case "short":
            view.message = status.recordsWatched ? POPUP_STRINGS.shortRecorded : POPUP_STRINGS.shortNotRecorded;
            return view;
        case "inactive":
            view.message = POPUP_STRINGS.turnedOff[status.feedPage] || POPUP_STRINGS.inactive;
            return view;
        default:
            view.message = POPUP_STRINGS.error;
            return view;
    }

    let counts = status.counts || {};
    view.rows = HIDE_REASON_ORDER
        .filter(reason => counts[reason] > 0)
        .map(reason => ({reason, label: reasonLabel(reason, status.durationMinutes), count: counts[reason]}));
    view.total = status.total || 0;
    view.showSwitch = true;
    view.hideWatched = Boolean(status.hideWatched);
    if (view.total === 0) {
        view.message = POPUP_STRINGS.nothingHidden;
    }
    return view;
}

// The sync row's text from getSyncDiagnostics()
function buildSyncText(diagnostics) {
    if (diagnostics.syncError) {
        return POPUP_STRINGS.syncFailed;
    }
    if (diagnostics.notSynced > 0) {
        return diagnostics.quotaFull
            ? msgCount("popup_notSyncedQuota", diagnostics.notSynced)
            : msgCount("popup_notSynced", diagnostics.notSynced);
    }
    return POPUP_STRINGS.inSync;
}

function renderPageView(view) {
    document.getElementById("popup-hidden-heading").textContent = view.heading;
    let message = document.getElementById("popup-message");
    message.textContent = view.message || "";
    message.classList.toggle("hidden", !view.message);

    let list = document.getElementById("popup-counts");
    list.replaceChildren(...view.rows.map(row => {
        let item = document.createElement("li");
        item.className = "popup-counts__row";
        item.dataset.reason = row.reason;
        let label = document.createElement("span");
        label.className = "popup-counts__label";
        label.textContent = row.label;
        let count = document.createElement("span");
        count.className = "popup-counts__count";
        count.textContent = formatNumber(row.count);
        item.append(label, count);
        return item;
    }));
    list.classList.toggle("hidden", view.rows.length === 0);
    list.setAttribute("aria-label", POPUP_STRINGS.countsLabel);

    let total = document.getElementById("popup-total");
    total.classList.toggle("hidden", !view.total);
    total.title = POPUP_STRINGS.totalLabel;
    // a plain span's aria-label isn't read out: the label goes in as visually hidden text
    let totalLabel = document.createElement("span");
    totalLabel.className = "visually-hidden";
    totalLabel.textContent = msg("popup_totalLabelSpoken", [POPUP_STRINGS.totalLabel]) + " ";
    total.replaceChildren(totalLabel, view.total ? formatNumber(view.total) : "");

    document.getElementById("popup-hide-watched-row").classList.toggle("hidden", !view.showSwitch);
    let toggle = document.getElementById("popup-hide-watched");
    toggle.checked = view.hideWatched;
    toggle.disabled = false;
}

async function sendToTab(message) {
    try {
        return await popupApi.tabs.sendMessage(targetTabId, message);
    } catch (e) {
        // no content script in the tab: not YouTube, or loaded before the extension was
        return null;
    }
}

async function getTargetTab() {
    // Test-only: ?tab=<id> points the popup, opened as a page, at another tab (the visual harness
    // can't open the real popup). Normally the popup belongs to the active tab of its window.
    let param = new URLSearchParams(window.location.search).get("tab");
    if (param !== null && /^\d+$/.test(param)) {
        return popupApi.tabs.get(Number(param));
    }
    let tabs = await popupApi.tabs.query({active: true, currentWindow: true});
    return tabs[0];
}

async function loadPageStatus() {
    let tab = null;
    try {
        tab = await getTargetTab();
    } catch (e) {
        logError(e);
    }
    // tab.url is only there for tabs the extension has host permission for, i.e. YouTube
    let isYouTube = Boolean(tab && isYouTubeUrl(tab.url));
    targetTabId = tab ? tab.id : null;
    let status = isYouTube ? await sendToTab({action: POPUP_STATUS_ACTION}) : null;
    renderPageView(buildPageView(status, isYouTube));
}

async function loadHistoryStatus() {
    let stored = document.getElementById("popup-stored");
    let sync = document.getElementById("popup-sync");
    try {
        let diagnostics = await getSyncDiagnostics();
        stored.textContent = formatNumber(diagnostics.watchedCount);
        sync.textContent = buildSyncText(diagnostics);
        sync.classList.toggle("popup-stats__value--warning", diagnostics.notSynced > 0 || diagnostics.syncError !== null);
    } catch (e) {
        stored.textContent = POPUP_STRINGS.unavailable;
        sync.textContent = POPUP_STRINGS.unavailable;
        logError(e);
    }
}

async function hideWatchedToggled(event) {
    let toggle = event.target;
    toggle.disabled = true;
    let status = await sendToTab({action: POPUP_SET_HIDE_WATCHED_ACTION, value: toggle.checked});
    renderPageView(buildPageView(status, true));
    if (!toggle.closest(".hidden")) {
        toggle.focus();
    }
}

function fillPopupTexts() {
    document.documentElement.lang = uiLocale();
    document.title = POPUP_STRINGS.documentTitle;
    for (let elem of document.querySelectorAll("[data-text]")) {
        elem.textContent = POPUP_STRINGS[elem.dataset.text];
    }
}

function initPopup() {
    fillPopupTexts();
    document.getElementById("popup-hide-watched").addEventListener("change", hideWatchedToggled);
    document.getElementById("popup-open-settings").addEventListener("click", () => {
        Promise.resolve(popupApi.runtime.openOptionsPage()).finally(() => window.close());
    });
    loadPageStatus();
    loadHistoryStatus();
}

document.addEventListener("DOMContentLoaded", initPopup);
