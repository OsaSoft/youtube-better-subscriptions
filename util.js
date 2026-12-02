const LOG_HEADER = "[YT-Better-Subs] ";

// Log levels: 1=ERROR, 2=WARN, 3=INFO, 4=DEBUG
const LOG_LEVEL = { ERROR: 1, WARN: 2, INFO: 3, DEBUG: 4 };

function getLogLevel() {
    return settings["settings.log.level"] ?? LOG_LEVEL.ERROR;
}

function log(content) {
    if (getLogLevel() >= LOG_LEVEL.INFO) {
        console.log(prepareMessage(content));
    }
}

function logDebug(content) {
    if (getLogLevel() >= LOG_LEVEL.DEBUG) {
        console.log(prepareMessage(content));
    }
}

function logWarn(content) {
    if (getLogLevel() >= LOG_LEVEL.WARN) {
        console.warn(prepareMessage(content));
    }
}

function logError(error) {
    // Always print errors regardless of log level
    console.error(prepareMessage("ERROR! "), error?.message ?? error);
    if (error?.stack) console.error(error.stack.substring(0, 1000));
}

function prepareMessage(content = null) {
    let message = LOG_HEADER;
    if (content != null) message += (typeof content === 'object') ? JSON.stringify(content) : content;

    return message;
}

function download(filename, content, applicationType = "text/plain") {
    let element = document.createElement('a');
    element.setAttribute('href', 'data:' + applicationType + ';charset=utf-8,' + encodeURIComponent(content));
    element.setAttribute('download', filename);

    element.style.display = 'none';
    document.body.appendChild(element);

    element.click();

    document.body.removeChild(element);
}
function isRendered(domObj) {
    if (domObj == document.body) {
        return true;
    }

    var cs = getComputedStyle(domObj);
    if (cs.getPropertyValue("display") != "none" && cs.getPropertyValue("visibility") != "hidden") {
        return isRendered(domObj.parentNode);
    }
    return false;
}

// Length of a string in UTF-8 bytes (TextEncoder isn't available everywhere this runs)
function utf8ByteLength(text) {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
        let code = text.charCodeAt(i);
        if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xD800 && code <= 0xDBFF && (text.charCodeAt(i + 1) & 0xFC00) === 0xDC00) {
            // a surrogate pair: one 4-byte character
            bytes += 4;
            i++;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

// The bytes a storage.sync item counts against the quota, measured as Chrome does: the key's length
// plus the length of the value as JSON, both in UTF-8
function syncItemBytes(key, value) {
    return utf8ByteLength(key) + utf8ByteLength(JSON.stringify(value));
}

// --- Interface text (#309) ---
// Every text the extension shows comes from _locales/<language>/messages.json, in the browser's
// language, falling back to English. Keys are string literals at every call, so the test that checks
// them against messages.json can find them.

// browser.i18n in Firefox, chrome.i18n in Chrome. Looked up on each call: this file runs before
// common.js picks brwsr.
function getI18nApi() {
    if (typeof browser !== "undefined" && browser && browser.i18n) {
        return browser.i18n;
    }
    if (typeof chrome !== "undefined" && chrome && chrome.i18n) {
        return chrome.i18n;
    }
    return null;
}

// The message's text, with substitutions for its placeholders in order ($1, $2, … in messages.json).
// A missing message comes back as its key, so it shows up rather than leaving an empty label.
function msg(key, substitutions = []) {
    let api = getI18nApi();
    let text = api ? api.getMessage(key, substitutions.map(String)) : "";
    return text || key;
}

// The language of the messages in use, from messages.json rather than the browser: a browser in a
// language without a translation gets English text, and with it English plurals and number format.
function uiLocale() {
    let locale = msg("locale");
    // without the i18n API (msg returns the key) Intl would fall back to the system's language
    if (!locale || locale === "locale") {
        return "en";
    }
    try {
        return Intl.getCanonicalLocales(locale)[0] || "en";
    } catch (e) {
        return "en";
    }
}

function formatNumber(number, options = {}) {
    return new Intl.NumberFormat(uiLocale(), options).format(number);
}

// "a, b and c" in the language of the messages. English as it always read here, without the comma
// before "and".
function formatList(items) {
    let locale = uiLocale();
    return new Intl.ListFormat(locale === "en" ? "en-GB" : locale, {type: "conjunction"}).format(items);
}

// A message about a number of things: key + "_one", "_other" (or "_few", "_many", … where the
// language has them) as the language's plural rules pick for the count, falling back to key +
// "_other". The count, formatted for the language, is $1; further substitutions follow it.
function msgCount(key, count, substitutions = []) {
    let locale = uiLocale();
    let api = getI18nApi();
    let args = [formatNumber(count), ...substitutions].map(String);
    let form = new Intl.PluralRules(locale).select(count);
    let text = api ? api.getMessage(key + "_" + form, args) : "";
    if (!text && api) {
        text = api.getMessage(key + "_other", args);
    }
    return text || key;
}
