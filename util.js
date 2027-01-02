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
// language or the one chosen in settings, falling back to English. Keys are string literals at every call, so the test that checks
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

// The languages the extension has (the folders in _locales), by their own name for the language
// setting. A new translation is added here too.
const UI_LANGUAGES = Object.freeze({
    "en": "English",
    "de": "Deutsch",
    "es": "Español",
    "cs": "Čeština",
});

// The language chosen in settings (settings.ui.language) in place of the browser's: its messages,
// then English's for any it lacks, each keyed by the lowercased message name. null while the
// browser's language is used, through the i18n API.
let uiCatalogs = null;

function isUiLanguage(language) {
    return typeof language === "string" && Object.prototype.hasOwnProperty.call(UI_LANGUAGES, language);
}

// The messages to use for language, from its messages.json and English's (parsed JSON each), or null
// for the browser's language
function setUiCatalogs(language, catalogs) {
    if (!isUiLanguage(language) || !Array.isArray(catalogs) || catalogs.length === 0) {
        uiCatalogs = null;
        return;
    }
    uiCatalogs = catalogs.map(catalog => {
        let byKey = {};
        for (let name of Object.keys(catalog || {})) {
            byKey[name.toLowerCase()] = catalog[name];
        }
        return byKey;
    });
}

// The files setUiCatalogs() takes for language: its own, then English's
function uiCatalogFiles(language) {
    return language === "en" ? ["_locales/en/messages.json"] : ["_locales/" + language + "/messages.json", "_locales/en/messages.json"];
}

// A message of the chosen language with its placeholders filled, as browsers do: each $NAME$ becomes
// its placeholder's content, then $1..$9 the substitutions and $$ a literal $. "" if it has none.
function catalogMessage(key, substitutions) {
    let entry = null;
    for (let catalog of uiCatalogs) {
        entry = catalog[String(key).toLowerCase()];
        if (entry) {
            break;
        }
    }
    if (!entry || typeof entry.message !== "string") {
        return "";
    }
    let placeholders = {};
    for (let name of Object.keys(entry.placeholders || {})) {
        placeholders[name.toLowerCase()] = entry.placeholders[name].content;
    }
    let expanded = entry.message.replace(/\$([A-Za-z0-9_@]+)\$/g, (match, name) => {
        let content = placeholders[name.toLowerCase()];
        return content === undefined ? match : content;
    });
    return expanded.replace(/\$(\$|[1-9])/g, (match, ref) => {
        if (ref === "$") {
            return "$";
        }
        let value = substitutions[Number(ref) - 1];
        return value === undefined ? "" : String(value);
    });
}

// The extension's own pages (settings, changelog, popup) keep the chosen language in their
// localStorage, so they show it from the first paint: storage.sync stays where the setting lives, and
// followUiLanguage() brings the copy in line with it.
const UI_LANGUAGE_PAGE_KEY = "ui.language";

function isExtensionPage() {
    return typeof location !== "undefined" && /^(chrome|moz)-extension:$/.test(location.protocol);
}

function pageUiLanguage() {
    try {
        let language = localStorage.getItem(UI_LANGUAGE_PAGE_KEY);
        return isUiLanguage(language) ? language : "";
    } catch (e) {
        return "";
    }
}

// The language this page was loaded in. Not pageUiLanguage() later on: every page of the extension
// shares that copy, so a second settings tab would find it changed by the first and stay as it is.
let shownPageUiLanguage = null;

// Synchronous on purpose: the page's first text is already in the chosen language
function loadPageUiLanguage() {
    let language = pageUiLanguage();
    shownPageUiLanguage = language;
    if (!language) {
        return;
    }
    try {
        setUiCatalogs(language, uiCatalogFiles(language).map(file => {
            let request = new XMLHttpRequest();
            request.open("GET", "/" + file, false);
            request.send();
            return JSON.parse(request.responseText);
        }));
    } catch (e) {
        setUiCatalogs(null);
    }
}

// An extension page follows the language setting ("" for the browser's): if the page was shown in
// another one, it remembers this one and reloads.
function followUiLanguage(language) {
    language = isUiLanguage(language) ? language : "";
    if (language === (shownPageUiLanguage === null ? pageUiLanguage() : shownPageUiLanguage)) {
        return;
    }
    try {
        if (language) {
            localStorage.setItem(UI_LANGUAGE_PAGE_KEY, language);
        } else {
            localStorage.removeItem(UI_LANGUAGE_PAGE_KEY);
        }
    } catch (e) {
        return;
    }
    // only when the copy took, or the page would reload for ever
    if (pageUiLanguage() === language) {
        location.reload();
    }
}

// The message's text in the chosen language, or the browser's; "" if there is none
function lookupMessage(key, substitutions) {
    if (uiCatalogs) {
        return catalogMessage(key, substitutions);
    }
    let api = getI18nApi();
    return api ? api.getMessage(key, substitutions) : "";
}

// The message's text, with substitutions for its placeholders in order ($1, $2, … in messages.json).
// A missing message comes back as its key, so it shows up rather than leaving an empty label.
function msg(key, substitutions = []) {
    return lookupMessage(key, substitutions.map(String)) || key;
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
    let args = [formatNumber(count), ...substitutions].map(String);
    let form = new Intl.PluralRules(locale).select(count);
    return lookupMessage(key + "_" + form, args) || lookupMessage(key + "_other", args) || key;
}

if (isExtensionPage()) {
    loadPageUiLanguage();
}
