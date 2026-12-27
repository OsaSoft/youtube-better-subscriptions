// First script of probe.html: records what a script sees while the page loads
let probeLog = [];
probeLog.push("first: readyState=" + document.readyState + ", second=" + typeof probeSecond);
// runs when this script has ended, before the next one starts
Promise.resolve().then(() => 0).then(() => probeLog.push("first's promise reactions"));

for (const type of ["readystatechange", "DOMContentLoaded"]) {
    document.addEventListener(type, () => probeLog.push(type + ": readyState=" + document.readyState));
}
window.addEventListener("load", () => probeLog.push("load: readyState=" + document.readyState));

// answered while the browser fetches the next script, or after the last one
chrome.storage.local.get("probe", () => probeLog.push("storage answered"));
