// --init-script for the harness: simulates a YouTube layout change the extension doesn't know (#307).
// Feed cards lose the Polymer classes queries.js matches them by (style-scope ytd-rich-grid-renderer),
// so the extension recognises none of them. The layout break warning should appear about 10 s later.
// Old card layout only: the class-less cards of #314 are recognised by their children, not classes.
(() => {
    const strip = root => root.querySelectorAll('ytd-rich-item-renderer[class]').forEach(card => card.removeAttribute('class'));
    new MutationObserver(() => strip(document)).observe(document, {childList: true, subtree: true, attributes: true, attributeFilter: ['class']});
})();
