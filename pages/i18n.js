// Puts the extension's pages into the browser's language (#309), from _locales via msg() in util.js.
// Loaded as the last script of <body>, without defer, so the text changes before the first paint.
//
// data-i18n="key"            the element's text. Child elements stay: they stand for the message's
//                            placeholders in order ($1, $2, …), so a translation can move them.
// data-i18n-title="key"      and data-i18n-aria-label, -placeholder, -alt: that attribute
//
// An element whose message is missing keeps the English text it has in the HTML.

const I18N_ATTRIBUTES = ["title", "aria-label", "placeholder", "alt"];
// marks where a child element goes in a message's text; never in a translation
const I18N_CHILD_MARK = "\u0001";

function i18nMessage(key, substitutions = []) {
    let text = msg(key, substitutions);
    return text === key ? null : text;
}

function localizeText(elem) {
    let children = [...elem.children];
    let marks = children.map((child, index) => I18N_CHILD_MARK + index + I18N_CHILD_MARK);
    let text = i18nMessage(elem.getAttribute("data-i18n"), marks);
    if (text === null) {
        return;
    }
    let parts = text.split(new RegExp(I18N_CHILD_MARK + "(\\d+)" + I18N_CHILD_MARK));
    // odd parts are the indexes of child elements, even ones the text between them
    elem.replaceChildren(...parts.map((part, index) => index % 2 ? children[Number(part)] : document.createTextNode(part)));
}

function localizePage() {
    document.documentElement.setAttribute("lang", uiLocale());
    for (let elem of document.querySelectorAll("[data-i18n]")) {
        localizeText(elem);
    }
    for (let attribute of I18N_ATTRIBUTES) {
        for (let elem of document.querySelectorAll("[data-i18n-" + attribute + "]")) {
            let text = i18nMessage(elem.getAttribute("data-i18n-" + attribute));
            if (text !== null) {
                elem.setAttribute(attribute, text);
            }
        }
    }
}

localizePage();
