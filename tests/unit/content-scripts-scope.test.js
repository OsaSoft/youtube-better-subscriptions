/**
 * The content scripts of manifest.json share one global scope in the browser: a top-level const,
 * let or class that two of them declare stops the later script from loading at all, and a function
 * declared twice silently replaces the first. Other tests load each script into a context of its
 * own and can't see that; these load them together, in the manifest's order.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const CONTENT_SCRIPTS = manifest.content_scripts.flatMap(entry => entry.js);

const source = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

// The names a script declares at its top level (declarations start at column 0 in this codebase)
function topLevelNames(code) {
    const names = [];
    const pattern = /^(?:(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)|(?:const|let|var|class)\s+([A-Za-z_$][\w$]*))/gm;
    for (const match of code.matchAll(pattern)) {
        names.push(match[1] || match[2]);
    }
    return names;
}

describe('content scripts in one global scope', () => {
    test('the manifest lists route.js before the scripts that use it', () => {
        const route = CONTENT_SCRIPTS.indexOf('route.js');
        expect(CONTENT_SCRIPTS.indexOf('historyCore.js')).toBeLessThan(CONTENT_SCRIPTS.indexOf('common.js'));
        expect(route).toBeGreaterThan(CONTENT_SCRIPTS.indexOf('common.js'));
        expect(route).toBeGreaterThan(CONTENT_SCRIPTS.indexOf('channelExceptions.js'));
        for (const user of ['videos/Video.js', 'layoutCheck.js', 'vid.js', 'popupStatus.js', 'pageHandler.js']) {
            expect(route).toBeLessThan(CONTENT_SCRIPTS.indexOf(user));
        }
    });

    test('no two of them declare the same top-level name', () => {
        const declaredBy = new Map();
        const duplicates = [];
        for (const file of CONTENT_SCRIPTS) {
            for (const name of topLevelNames(source(file))) {
                if (declaredBy.has(name)) {
                    duplicates.push(`${name} (${declaredBy.get(name)}, ${file})`);
                } else {
                    declaredBy.set(name, file);
                }
            }
        }
        expect(duplicates).toEqual([]);
    });

    test('they all load into one context, in order', () => {
        const context = {
            console, document, window, location: window.location, navigator, URL, URLSearchParams,
            MutationObserver, Event, Node, setTimeout, clearTimeout, setInterval, clearInterval,
            requestAnimationFrame: callback => setTimeout(callback, 0),
            browser: global.browser,
        };
        vm.createContext(context);
        for (const file of CONTENT_SCRIPTS) {
            const filePath = path.join(ROOT, file);
            expect(() => vm.runInContext(source(file), context, { filename: filePath })).not.toThrow();
        }
        // each script's top level ran: its declarations are there
        expect(vm.runInContext('typeof parseRoute', context)).toBe('function');
        expect(vm.runInContext('typeof initExtension', context)).toBe('function');
    });

    test('one video-id pattern: only historyCore.js spells out an 11-character id', () => {
        const spelled = CONTENT_SCRIPTS.filter(file => /\{11\}/.test(source(file)));
        expect(spelled).toEqual(['historyCore.js']);
    });
});
