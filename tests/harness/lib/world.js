/**
 * A world: one browser profile with the extension installed. It owns the virtual clock, the
 * storage, and the contexts the extension's code runs in (YouTube tabs with the content scripts,
 * the extension's own pages, the background). See ../README.md.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');
const { JSDOM, VirtualConsole } = require('jsdom');
const { createClock, microtasks, DATE_SHIM } = require('./clock');
const { createStorage } = require('./storage');
const { createExtensionApi } = require('./extension-api');

const REPO_ROOT = path.join(__dirname, '../../..');
const FIXTURES = path.join(REPO_ROOT, 'tests/fixtures');

// 32 characters a-p, as Chrome's ids are; a UUID for Firefox
const CHROME_EXTENSION_ID = 'ybsharnessabcdefghijklmnopabcdef'.replace(/[^a-p]/g, 'a');
const FIREFOX_EXTENSION_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

// Tuesday 1 December 2026, 12:00 UTC: a whole second, as sync storage keeps whole seconds
const DEFAULT_NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

const EMPTY_YOUTUBE_BODY = '<ytd-app><div id="content"><ytd-page-manager id="page-manager"></ytd-page-manager></div></ytd-app>';

// The real process: Jest gives tests a stand-in whose events never fire
const realProcess = vm.runInThisContext('process');

const openWorlds = new Set();
// every world made since the last check, closed or not: closing a world does not excuse it
const worldsMade = new Set();
const announcedRoots = new Set();

// An unhandled rejection of a promise that belongs to one of the contexts is that context's error.
// Handling it here takes it off Jest's list (Node then reports it as handled), so a test can claim
// it; one nobody claims fails the test through world.verify().
function onUnhandledRejection(reason, promise) {
    for (const world of openWorlds) {
        for (const context of world.contexts) {
            if (promise instanceof context.global.Promise) {
                promise.catch(() => {});
                context.reportError('rejection', reason, 'unhandled promise rejection');
                return;
            }
        }
    }
}

// --- scripts ---

// One compiled script per file and test file. The file URL as its name is what lets V8 coverage
// (Jest's coverageProvider "v8") attribute the code to the shipped source.
const scriptCache = new Map();

function compile(file) {
    if (!scriptCache.has(file)) {
        scriptCache.set(file, new vm.Script(fs.readFileSync(file, 'utf8'), { filename: pathToFileURL(file).href }));
    }
    return scriptCache.get(file);
}

// A manifest match pattern (scheme://host/path with * wildcards) as a test for a URL
function matchesPattern(pattern, url) {
    if (pattern === '<all_urls>') {
        return /^(https?|file|ftp):/.test(url.href);
    }
    const parts = /^(\*|https?|file|ftp):\/\/(\*|(?:\*\.)?[^/*]+|)(\/.*)$/.exec(pattern);
    if (!parts) {
        throw new Error('Not a match pattern: ' + pattern);
    }
    const [, scheme, host, pathGlob] = parts;
    const urlScheme = url.protocol.slice(0, -1);
    if (scheme === '*' ? !/^https?$/.test(urlScheme) : scheme !== urlScheme) {
        return false;
    }
    if (host !== '*') {
        if (host.startsWith('*.')) {
            const base = host.slice(2);
            if (url.hostname !== base && !url.hostname.endsWith('.' + base)) {
                return false;
            }
        } else if (url.hostname !== host) {
            return false;
        }
    }
    const pathPattern = new RegExp('^' + pathGlob.split('*').map(text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    return pathPattern.test(url.pathname + url.search);
}

function formatArgument(value) {
    if (typeof value === 'string') {
        return value;
    }
    if (value && typeof value === 'object' && typeof value.stack === 'string') {
        return value.stack;
    }
    try {
        return JSON.stringify(value);
    } catch (e) {
        return String(value);
    }
}

function describeError(error) {
    if (error && typeof error === 'object' && 'message' in error) {
        return (error.name || 'Error') + ': ' + error.message;
    }
    return String(error);
}

/**
 * @param {object} [options]
 * @param {"chrome"|"firefox"} [options.flavour] default "chrome"
 * @param {number} [options.now] the virtual time the world starts at, ms since the epoch
 * @param {string} [options.locale] the browser's UI language, default "en"
 * @param {object} [options.sync] initial storage.sync
 * @param {object} [options.local] initial storage.local
 * @param {"events-first"|"answer-first"} [options.order] storage delivery order
 * @param {boolean} [options.eventsPerKey] one storage.onChanged event per changed key
 * @param {object} [options.manifest] used in place of the checkout's manifest.json
 * @param {string} [options.root] the checkout to load the extension from; default YBS_SOURCE_ROOT
 * or this repository
 * @param {boolean} [options.promiseListeners] whether an onMessage listener may answer by
 * returning a promise; default: only in Firefox
 * @param {boolean} [options.background] start the background at once, as a browser does
 * @param {boolean} [options.echo] print the contexts' console output (or set YBS_HARNESS_ECHO=1)
 */
function createWorld(options = {}) {
    const flavour = options.flavour || 'chrome';
    if (flavour !== 'chrome' && flavour !== 'firefox') {
        throw new TypeError('flavour is "chrome" or "firefox"');
    }
    const root = path.resolve(options.root || process.env.YBS_SOURCE_ROOT || REPO_ROOT);
    const manifest = options.manifest || JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    const clock = createClock({ now: options.now === undefined ? DEFAULT_NOW : options.now });
    const extensionId = flavour === 'chrome' ? CHROME_EXTENSION_ID : FIREFOX_EXTENSION_ID;
    const echo = options.echo || process.env.YBS_HARNESS_ECHO === '1';

    const world = {
        flavour,
        root,
        manifest,
        locale: options.locale || 'en',
        clock,
        extensionId,
        extensionBase: (flavour === 'chrome' ? 'chrome-extension://' : 'moz-extension://') + extensionId + '/',
        promiseListeners: options.promiseListeners === undefined ? flavour === 'firefox' : options.promiseListeners,
        contexts: [],
        tabs: [],
        nextTabId: 1,
        /** tabs the extension asked for with tabs.create: {id, url} */
        createdTabs: [],
        /** how often runtime.openOptionsPage was called */
        optionsPageOpened: 0,
        /** every message sent: {from, to: [names], message, response, error, answered} */
        messages: [],
        /** errors of the contexts nobody claimed yet: {context, kind, text, error, where} */
        errors: [],
        /** failed calls whose callback never read runtime.lastError: {context, message} */
        uncheckedLastErrors: [],
        /** names of the pages made with openBlank() */
        blankPages: new Set(),
        closed: false,
    };
    world.storage = createStorage({
        clock, flavour, sync: options.sync, local: options.local, order: options.order, eventsPerKey: options.eventsPerKey,
        beforeEvent: () => { world.wakeBackground('storage'); },
    });
    // the extension pages' localStorage: one per profile, shared by all of them
    const extensionLocalStorage = new Map();
    // and their Web Locks, exclusive ones only: name -> the end of its queue
    const extensionLocks = new Map();
    function requestLock(name, task) {
        const previous = extensionLocks.get(name) || Promise.resolve();
        const result = previous.then(() => task({ name, mode: 'exclusive' }));
        extensionLocks.set(name, result.then(() => {}, () => {}));
        return result;
    }

    world.tabInfo = tab => ({
        id: tab.id, index: world.tabs.filter(other => !other.closed).indexOf(tab), windowId: 1,
        active: tab.active, url: tab.context.url(), title: tab.context.document.title,
    });

    /** Virtual time now, ms since the epoch */
    world.now = () => clock.now();
    /** Runs everything that is ready (storage answers, events, messages, promises), without moving time */
    world.settle = () => clock.settle();
    /** Moves time forward, running the timers that come due, in order, and settling around each */
    world.advance = ms => clock.advance(ms);

    // Page loads in progress: a test that forgets to await one is still checked once it is done
    const loads = new Set();
    function track(promise) {
        loads.add(promise);
        const done = () => loads.delete(promise);
        promise.then(done, done);
        return promise;
    }
    world.loaded = () => Promise.allSettled([...loads]);

    // --- alarms and the background's life ---

    /** The alarms the extension has set: {name, scheduledTime, periodInMinutes}. They outlive the background. */
    world.alarms = [];
    const alarmTimers = clock.timersFor(null);
    const alarmIds = new Map();
    world.clearAlarm = name => {
        const index = world.alarms.findIndex(alarm => alarm.name === name);
        if (index === -1) {
            return false;
        }
        world.alarms.splice(index, 1);
        alarmTimers.clearTimeout(alarmIds.get(name));
        return true;
    };
    world.setAlarm = (name, info) => {
        const period = info.periodInMinutes;
        const delay = info.delayInMinutes === undefined ? period : info.delayInMinutes;
        if (typeof name !== 'string' || !(delay > 0)) {
            throw new TypeError('alarms.create needs a name and delayInMinutes or periodInMinutes');
        }
        world.clearAlarm(name);
        const alarm = { name, scheduledTime: clock.now() + delay * 60000, periodInMinutes: period };
        world.alarms.push(alarm);
        const ring = () => {
            const json = JSON.stringify(alarm);
            if (period === undefined) {
                world.clearAlarm(name);
            } else {
                alarm.scheduledTime += period * 60000;
                alarmIds.set(name, alarmTimers.setTimeout(ring, period * 60000));
            }
            for (const context of world.wakeBackground('alarmListeners').filter(other => other.kind !== 'content')) {
                clock.queueTask(context, 'alarms.onAlarm to ' + context.name, () => {
                    for (const listener of [...context.alarmListeners]) {
                        context.guard('alarms.onAlarm listener', () => listener(context.parse(json)));
                    }
                });
            }
        };
        alarmIds.set(name, alarmTimers.setTimeout(ring, delay * 60000));
    };

    // which events start the background again after stopBackground(), or null
    let wakesFor = null;
    /**
     * Stops the background as a browser does when it is idle (or when it likes): what it was doing never
     * continues. The next event it had a listener for (a storage change, a message, an alarm) starts it again.
     */
    world.stopBackground = () => {
        const background = world.contexts.find(context => context.kind === 'background');
        if (!background) {
            throw new Error('The background is not running');
        }
        wakesFor = {
            storage: world.storage.isListening(background),
            messageListeners: background.messageListeners.length > 0,
            alarmListeners: background.alarmListeners.length > 0,
        };
        background.close();
    };
    // Starts a stopped background if it listens to such events; returns the contexts
    world.wakeBackground = event => {
        if (wakesFor && wakesFor[event]) {
            world.startBackground();
        }
        return world.contexts;
    };

    // --- contexts ---

    function baseContext(name, kind) {
        if (world.contexts.some(other => other.name === name)) {
            throw new Error('There already is a context named ' + name);
        }
        const context = {
            name,
            kind,
            closed: false,
            /** files evaluated in this context, in order, relative to the checkout */
            scripts: [],
            /** what the context's code wrote with console.log/info/debug and console.warn */
            console: { log: [], warn: [] },
            lastError: undefined,
            lastErrorRead: false,
            closeHooks: [],
        };
        context.reportError = (errorKind, error, where) => {
            if (context.closed) {
                // what a page does while it is torn down is nobody's error
                return;
            }
            const text = errorKind === 'console.error' ? error : describeError(error);
            world.errors.push({ context: name, kind: errorKind, text, error, where });
            if (echo) {
                process.stderr.write('[' + name + '] ' + errorKind + ' (' + where + '): ' + text + '\n');
            }
        };
        context.guard = (where, fn) => {
            try {
                return fn();
            } catch (error) {
                context.reportError('uncaught', error, where);
                return undefined;
            }
        };
        // runtime.lastError is set only while the callback of the failed call runs
        context.withLastError = (message, fn) => {
            context.lastError = message ? context.parse(JSON.stringify({ message })) : undefined;
            context.lastErrorRead = false;
            try {
                context.guard('callback of an extension API call', fn);
            } finally {
                if (message && !context.lastErrorRead) {
                    // Chrome logs "Unchecked runtime.lastError" for these
                    world.uncheckedLastErrors.push({ context: name, message });
                }
                context.lastError = undefined;
            }
        };
        context.readLastError = () => {
            context.lastErrorRead = true;
            return context.lastError;
        };
        return context;
    }

    // What every context gets, whatever its global is
    function equip(context, global, vmContext) {
        context.global = global;
        context.parse = json => global.JSON.parse(json);
        context.newPromise = executor => new global.Promise(executor);
        context.newError = message => new global.Error(message);
        /** Evaluates code in the context's global scope, where the scripts' let and const live */
        context.eval = code => vm.runInContext(code, vmContext);
        /** The current value of a top-level binding of the scripts */
        context.get = name => vm.runInContext(name, vmContext);
        context.runScript = file => {
            if (context.closed) {
                return;
            }
            context.scripts.push(path.relative(root, file).split(path.sep).join('/'));
            let script;
            try {
                script = compile(file);
            } catch (error) {
                context.reportError('load', error, 'loading ' + path.relative(root, file));
                return;
            }
            try {
                script.runInContext(vmContext);
            } catch (error) {
                // as in the browser: the error is reported and the next script still runs
                context.reportError('uncaught', error, 'loading ' + path.relative(root, file));
            }
        };

        const timers = clock.timersFor(context);
        global.setTimeout = timers.setTimeout;
        global.setInterval = timers.setInterval;
        global.clearTimeout = timers.clearTimeout;
        global.clearInterval = timers.clearInterval;
        global.Date = vm.runInContext(DATE_SHIM, vmContext)(clock.now);
        context.timers = timers;

        const record = (list, method) => (...args) => {
            const text = args.map(formatArgument).join(' ');
            list.push(text);
            if (echo) {
                process.stderr.write('[' + context.name + '] ' + method + ': ' + text + '\n');
            }
        };
        global.console = {
            log: record(context.console.log, 'log'),
            info: record(context.console.log, 'info'),
            debug: record(context.console.log, 'debug'),
            warn: record(context.console.warn, 'warn'),
            error: (...args) => context.reportError('console.error', args.map(formatArgument).join(' '), 'console.error'),
        };

        global.fetch = resource => fetchFor(context, resource);

        const api = createExtensionApi(world, context);
        context.api = api;
        global.chrome = api;
        if (flavour === 'firefox') {
            global.browser = api;
        }
        world.contexts.push(context);

        /** Closes the context: its timers, listeners and pending tasks never run again */
        context.close = () => {
            if (context.closed) {
                return;
            }
            context.closed = true;
            clock.dropTimersOf(context);
            world.storage.detach(context);
            world.contexts.splice(world.contexts.indexOf(context), 1);
            if (context.tab) {
                context.tab.closed = true;
            }
            if (context.closeWindow) {
                // jsdom's own close: listeners and observers of the document stop
                context.closeWindow();
            }
            // e.g. messages this context had promised to answer
            for (const hook of context.closeHooks.splice(0)) {
                hook();
            }
        };
    }

    // fetch() of the extension's own files; there is no network
    function fetchFor(context, resource) {
        const url = String(resource && resource.url ? resource.url : resource);
        return context.newPromise((resolve, reject) => {
            clock.queueTask(context, 'fetch ' + url, () => {
                const file = extensionFile(url);
                const allowed = file && (context.kind !== 'content' || isWebAccessible(path.relative(root, file).split(path.sep).join('/'), context.url()));
                if (!file || !allowed || !fs.existsSync(file)) {
                    reject(new context.global.TypeError('Failed to fetch'));
                    return;
                }
                const text = fs.readFileSync(file, 'utf8');
                resolve({
                    ok: true,
                    status: 200,
                    url,
                    text: () => context.newPromise(done => done(text)),
                    json: () => context.newPromise((done, fail) => {
                        try {
                            done(context.parse(text));
                        } catch (error) {
                            fail(error);
                        }
                    }),
                });
            });
        });
    }

    // The file of the checkout an extension URL names, or null
    function extensionFile(url) {
        if (!url.startsWith(world.extensionBase)) {
            return null;
        }
        const relative = decodeURIComponent(url.slice(world.extensionBase.length).split(/[?#]/)[0]);
        const file = path.join(root, relative);
        return file.startsWith(root + path.sep) ? file : null;
    }

    function isWebAccessible(relative, pageUrl) {
        return (manifest.web_accessible_resources || []).some(entry =>
            (entry.matches || []).some(pattern => matchesPattern(pattern, new URL(pageUrl))) &&
            (entry.resources || []).some(glob =>
                new RegExp('^' + glob.split('*').map(text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(relative)));
    }

    // A context with a document: a YouTube tab or one of the extension's pages
    function domContext(name, kind, url, html) {
        const context = baseContext(name, kind);
        const virtualConsole = new VirtualConsole();
        virtualConsole.on('jsdomError', error => {
            const message = String(error && error.message);
            if (message.startsWith('Not implemented: navigation')) {
                // location.reload() and the like: the page asked to be loaded again
                context.navigations++;
            } else if (message.startsWith('Not implemented')) {
                context.notImplemented.push(message);
            } else {
                // an exception in an event listener or an observer callback
                context.reportError('uncaught', error.detail !== undefined ? error.detail : error, 'event listener');
            }
        });
        const dom = new JSDOM(html, { url, runScripts: 'outside-only', virtualConsole });
        const { window } = dom;
        context.dom = dom;
        /** how often the page tried to navigate or reload itself (location.reload()) */
        context.navigations = 0;
        /** jsdom features the page used that don't exist there, e.g. "Not implemented: window.scrollTo" */
        context.notImplemented = [];
        context.window = window;
        context.document = window.document;
        context.url = () => window.location.href;
        context.origin = () => (kind === 'content' ? window.location.origin : world.extensionBase.slice(0, -1));

        // The harness decides when the document is loading, interactive and complete: jsdom's own
        // DOMContentLoaded and load, which come at a real-time moment of its choosing, are stopped
        const ours = new WeakSet();
        let readyState = 'loading';
        for (const type of ['DOMContentLoaded', 'load', 'readystatechange']) {
            window.addEventListener(type, event => {
                if (!ours.has(event)) {
                    event.stopImmediatePropagation();
                }
            }, true);
        }
        Object.defineProperty(window.document, 'readyState', { configurable: true, get: () => readyState });
        context.setReadyState = state => {
            readyState = state;
        };
        context.fire = (target, type) => {
            const event = new window.Event(type, { bubbles: type === 'DOMContentLoaded' });
            ours.add(event);
            target.dispatchEvent(event);
        };

        equip(context, window, dom.getInternalVMContext());
        window.requestAnimationFrame = context.timers.requestAnimationFrame;
        window.cancelAnimationFrame = context.timers.cancelAnimationFrame;
        Object.defineProperty(window, 'performance', { configurable: true, value: { now: context.timers.performanceNow } });
        // jsdom has neither; these never report anything
        const Observer = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
        window.IntersectionObserver = window.IntersectionObserver || Observer;
        window.ResizeObserver = window.ResizeObserver || Observer;
        context.closeWindow = window.close.bind(window);
        window.close = () => {
            /** the page called window.close() (the popup does after opening the settings) */
            context.windowClosed = true;
            // the page goes once the code that closed it has returned
            clock.queueTask(null, 'window.close() of ' + name, () => context.close());
        };
        // No network: synchronous requests for the extension's own files only (util.js reads _locales
        // that way on the extension's pages), and for a content script only web-accessible ones
        window.XMLHttpRequest = class {
            open(method, requestUrl, isAsync) {
                if (isAsync !== false) {
                    throw new Error('The harness models only synchronous XMLHttpRequest of extension files');
                }
                const file = extensionFile(new URL(requestUrl, window.location.href).href);
                const allowed = file && (kind !== 'content' || isWebAccessible(path.relative(root, file).split(path.sep).join('/'), context.url()));
                this.file = allowed ? file : null;
            }
            send() {
                if (!this.file || !fs.existsSync(this.file)) {
                    throw new window.DOMException('Failed to load', 'NetworkError');
                }
                this.status = 200;
                this.responseText = fs.readFileSync(this.file, 'utf8');
            }
        };

        /** document.querySelector / querySelectorAll (as an array) */
        context.$ = selector => window.document.querySelector(selector);
        context.$$ = selector => [...window.document.querySelectorAll(selector)];
        /** Clicks the element (a selector or an element) as a user would */
        context.click = target => {
            const element = typeof target === 'string' ? context.$(target) : target;
            if (!element) {
                throw new Error('Nothing to click: ' + target + ' is not in ' + name);
            }
            element.click();
        };
        /** Sets a form field's value (or checked state) and fires input and change, as typing would */
        context.fill = (target, value) => {
            const element = typeof target === 'string' ? context.$(target) : target;
            if (!element) {
                throw new Error('Nothing to fill: ' + target + ' is not in ' + name);
            }
            if (element.type === 'checkbox' || element.type === 'radio') {
                element.checked = Boolean(value);
            } else {
                element.value = value;
            }
            element.dispatchEvent(new window.Event('input', { bubbles: true }));
            element.dispatchEvent(new window.Event('change', { bubbles: true }));
        };
        return context;
    }

    /**
     * Opens a tab at `url` and, if the manifest's content_scripts match it, runs their files in
     * order in the tab's one global scope, with the document already built (document_idle).
     * @param {string} url
     * @param {object} [options]
     * @param {string} [options.name] default "tab1", "tab2", …
     * @param {string} [options.body] HTML of the page's <body>
     * @param {string} [options.fixture] a file of tests/fixtures to use as the body
     * @param {string} [options.html] the whole document, in place of body/fixture
     * @param {boolean} [options.active] whether it becomes the active tab; default true
     * @returns {Promise} the tab's context
     */
    world.openTab = (url, options = {}) => track(loadTab(url, options));

    async function loadTab(url, options) {
        const id = world.nextTabId++;
        const name = options.name || 'tab' + id;
        const body = options.fixture ? fs.readFileSync(path.join(FIXTURES, options.fixture), 'utf8') : (options.body || EMPTY_YOUTUBE_BODY);
        const html = options.html || '<!DOCTYPE html><html><head><title>YouTube</title></head><body>' + body + '</body></html>';
        const context = domContext(name, 'content', url, html);
        const tab = { id, active: options.active !== false, closed: false, context };
        if (tab.active) {
            world.tabs.forEach(other => { other.active = false; });
        }
        world.tabs.push(tab);
        context.tab = tab;
        context.tabId = id;
        // document_idle: the document is complete before the scripts run
        context.setReadyState('complete');

        const location = new URL(url);
        const entries = (manifest.content_scripts || []).filter(entry =>
            (entry.matches || []).some(pattern => matchesPattern(pattern, location)));
        if (entries.length === 0) {
            // not a page of the extension's: no isolated world, no extension API
            world.storage.detach(context);
            delete context.window.chrome;
            delete context.window.browser;
        }
        for (const entry of entries) {
            for (const file of entry.js || []) {
                context.runScript(path.join(root, file));
                // every script ends with a microtask checkpoint
                await microtasks();
            }
        }

        /**
         * A navigation inside YouTube (it never reloads the page): yt-navigate-start, the URL and,
         * if given, the body change, then yt-navigate-finish. All in one task; settle or advance
         * afterwards.
         */
        context.navigate = (to, { body: newBody, fixture } = {}) => {
            const { window } = context;
            window.document.dispatchEvent(new window.Event('yt-navigate-start'));
            window.history.pushState({}, '', to);
            if (fixture) {
                newBody = fs.readFileSync(path.join(FIXTURES, fixture), 'utf8');
            }
            if (newBody !== undefined) {
                window.document.body.innerHTML = newBody;
            }
            window.document.dispatchEvent(new window.Event('yt-navigate-finish'));
        };
        return context;
    };

    /**
     * Makes a tab the active one, the tab the popup belongs to
     */
    world.activate = context => {
        world.tabs.forEach(tab => { tab.active = tab.context === context; });
    };

    /**
     * Opens one of the extension's pages from its HTML file: its <script src> tags run in document
     * order while document.readyState is "loading", then DOMContentLoaded and load fire, once each.
     * @param {string} file the page, relative to the checkout, e.g. "pages/settings/settings.html"
     * @param {object} [options]
     * @param {string} [options.name] default: the file's name without ".html"
     * @param {string} [options.search] the URL's query, e.g. "?tab=3"
     * @param {boolean} [options.yieldBetweenScripts] let pending storage answers, events and
     * messages arrive before each script tag and before DOMContentLoaded, as can happen while the
     * browser fetches the next script
     * @returns {Promise} the page's context
     */
    world.openPage = (file, options = {}) => track(loadPage(file, options));

    async function loadPage(file, options) {
        const htmlFile = path.join(root, file);
        const name = options.name || path.basename(file, '.html');
        const url = world.extensionBase + file + (options.search || '');
        const context = domContext(name, 'page', url, fs.readFileSync(htmlFile, 'utf8'));
        const { window } = context;

        const store = extensionLocalStorage;
        Object.defineProperty(window, 'localStorage', {
            configurable: true,
            value: {
                getItem: key => (store.has(String(key)) ? store.get(String(key)) : null),
                setItem: (key, value) => { store.set(String(key), String(value)); },
                removeItem: key => { store.delete(String(key)); },
                clear: () => store.clear(),
                key: index => [...store.keys()][index] ?? null,
                get length() { return store.size; },
            },
        });
        Object.defineProperty(window.navigator, 'locks', { configurable: true, value: { request: requestLock } });
        const runTag = async script => {
            if (script.async || script.type === 'module') {
                throw new Error('The harness does not model async or module scripts (' + file + ')');
            }
            if (options.yieldBetweenScripts) {
                await clock.settle();
            }
            if (!script.hasAttribute('src')) {
                // Manifest V3's content security policy: inline scripts don't run
                context.reportError('csp', new Error('Refused to execute inline script in ' + file), 'loading ' + file);
                return;
            }
            const scriptFile = extensionFile(new URL(script.getAttribute('src'), url).href);
            if (!scriptFile || !fs.existsSync(scriptFile)) {
                context.reportError('load', new Error('Failed to load ' + script.getAttribute('src') + ' (net::ERR_FILE_NOT_FOUND)'), 'loading ' + file);
                return;
            }
            context.runScript(scriptFile);
            // every script ends with a microtask checkpoint
            await microtasks();
        };
        const scripts = [...window.document.querySelectorAll('script')];
        for (const script of scripts.filter(tag => !tag.defer)) {
            await runTag(script);
        }
        if (context.closed) {
            return context;
        }
        // the document is parsed: deferred scripts, then DOMContentLoaded, then load
        context.setReadyState('interactive');
        context.fire(window.document, 'readystatechange');
        for (const script of scripts.filter(tag => tag.defer)) {
            await runTag(script);
        }
        if (options.yieldBetweenScripts) {
            await clock.settle();
        }
        context.fire(window.document, 'DOMContentLoaded');
        await microtasks();
        context.setReadyState('complete');
        context.fire(window.document, 'readystatechange');
        context.fire(window, 'load');
        await microtasks();
        return context;
    };

    /**
     * An extension page with an empty document and no scripts: a bare context with the extension
     * API (context.api), for probing the API and for the harness's own tests.
     */
    world.openBlank = (name = 'blank') => {
        world.blankPages.add(name);
        const context = domContext(name, 'page', world.extensionBase + name + '.html', '<!DOCTYPE html><html><head></head><body></body></html>');
        context.setReadyState('complete');
        return context;
    };

    /** Opens the settings page (the manifest's options_ui.page) */
    world.openSettings = (options = {}) => world.openPage(manifest.options_ui.page, { name: 'settings', ...options });
    /** Opens the toolbar popup (action.default_popup); it belongs to the active tab */
    world.openPopup = (options = {}) => world.openPage(manifest.action.default_popup, { name: 'popup', ...options });

    /**
     * Starts the background script(s) of the manifest: a service worker without window and
     * document in Chrome, a page with a document in Firefox.
     * @returns the background's context; install(details) fires runtime.onInstalled
     */
    world.startBackground = () => {
        wakesFor = null;
        const background = manifest.background || {};
        let context;
        if (flavour === 'chrome') {
            if (!background.service_worker) {
                throw new Error('The manifest has no background.service_worker');
            }
            context = baseContext('background', 'background');
            const global = vm.createContext({});
            const realm = vm.runInContext('globalThis', global);
            context.url = () => world.extensionBase + background.service_worker;
            context.origin = () => world.extensionBase.slice(0, -1);
            equip(context, realm, global);
            realm.self = realm;
            // what a worker has besides the language itself, as far as the extension may use it
            Object.assign(realm, { URL, URLSearchParams, TextEncoder, TextDecoder, structuredClone, atob, btoa });
            realm.queueMicrotask = callback => queueMicrotask(() => context.guard('microtask', callback));
            realm.performance = { now: context.timers.performanceNow };
            // runs the files at once in the worker's scope; an exception in one is the caller's
            realm.importScripts = (...urls) => {
                for (const url of urls) {
                    const file = extensionFile(new URL(url, context.url()).href);
                    if (!file || !fs.existsSync(file)) {
                        throw context.newError('Failed to load ' + url);
                    }
                    context.scripts.push(path.relative(root, file).split(path.sep).join('/'));
                    compile(file).runInContext(global);
                }
            };
            context.runScript(path.join(root, background.service_worker));
        } else {
            const files = background.scripts || [];
            context = domContext('background', 'background', world.extensionBase + '_generated_background_page.html',
                '<!DOCTYPE html><html><head></head><body></body></html>');
            for (const file of files) {
                context.runScript(path.join(root, file));
            }
            context.setReadyState('complete');
        }
        /** Fires runtime.onStartup: the browser was started */
        context.startup = () => {
            clock.queueTask(context, 'runtime.onStartup', () => {
                for (const listener of [...context.startupListeners]) {
                    context.guard('runtime.onStartup listener', () => listener());
                }
            });
        };
        /** Fires runtime.onInstalled, e.g. install({reason: "install"}) or {reason: "update", previousVersion} */
        context.install = (details = { reason: 'install' }) => {
            const json = JSON.stringify(details);
            clock.queueTask(context, 'runtime.onInstalled', () => {
                for (const listener of [...context.installedListeners]) {
                    context.guard('runtime.onInstalled listener', () => listener(context.parse(json)));
                }
            });
        };
        return context;
    };

    // --- errors ---

    /**
     * Takes the errors that match off the list of unclaimed errors and returns them. Throws if
     * none matches: a test that expects an error must see it.
     * @param {string|RegExp|function} matcher against the error's text (a function gets the entry)
     * @param {object} [filter] {context, kind: "uncaught"|"rejection"|"console.error"|"load"|"csp"}
     */
    world.claimErrors = (matcher, filter = {}) => {
        const claimed = world.takeErrors(matcher, filter);
        if (claimed.length === 0) {
            throw new Error('No context error matches ' + matcher + '. Unclaimed errors:\n' + formatErrors());
        }
        return claimed;
    };

    /**
     * Like claimErrors, but returns an empty list when nothing matches: for a scenario whose
     * expectation is that the error does not happen (knownBug).
     */
    world.takeErrors = (matcher, filter = {}) => {
        const test = typeof matcher === 'function' ? matcher
            : matcher instanceof RegExp ? entry => matcher.test(entry.text)
                : entry => entry.text.includes(matcher);
        const taken = world.errors.filter(entry =>
            (filter.context === undefined || entry.context === filter.context) &&
            (filter.kind === undefined || entry.kind === filter.kind) && test(entry));
        world.errors = world.errors.filter(entry => !taken.includes(entry));
        return taken;
    };

    function formatErrors() {
        if (world.errors.length === 0) {
            return '  (none)';
        }
        return world.errors.map(entry => '  [' + entry.context + '] ' + entry.kind + ' (' + entry.where + '): ' + entry.text).join('\n');
    }

    /**
     * Throws if a context had an error the test didn't claim, or the test set up a storage rule
     * that never matched or left an operation held. Called for every world after each test.
     */
    world.verify = () => {
        const problems = [];
        if (world.errors.length > 0) {
            problems.push('Errors in the extension\'s contexts that the test did not claim (world.claimErrors):\n' + formatErrors());
        }
        const loose = world.storage.loose();
        if (loose.length > 0) {
            problems.push(loose.map(text => '  ' + text).join('\n'));
        }
        if (problems.length > 0) {
            throw new Error(problems.join('\n'));
        }
    };

    /**
     * For the harness's own tests: checks that verify() fails with the given text, and accepts
     * that, so the check after the test doesn't fail for it again.
     */
    world.expectVerifyToFail = pattern => {
        let message = null;
        try {
            world.verify();
        } catch (error) {
            message = error.message;
        }
        if (message === null || !pattern.test(message)) {
            throw new Error('verify() was expected to fail with ' + pattern + ', but ' + (message === null ? 'it passed' : 'it said:\n' + message));
        }
        // what was just seen is accepted; anything that happens from here on is checked again
        world.errors = [];
        world.storage.forgetLoose();
    };

    /** Closes every context. Called for every world after each test. */
    world.close = () => {
        if (world.closed) {
            return;
        }
        world.closed = true;
        for (const context of [...world.contexts]) {
            context.close();
        }
        openWorlds.delete(world);
        if (openWorlds.size === 0) {
            realProcess.removeListener('unhandledRejection', onUnhandledRejection);
        }
    };

    if (root !== REPO_ROOT && !announcedRoots.has(root)) {
        // evidence for runs against another checkout: which files were loaded
        announcedRoots.add(root);
        process.stderr.write('[page harness] loading the extension from ' + root + '\n');
    }
    if (openWorlds.size === 0) {
        realProcess.on('unhandledRejection', onUnhandledRejection);
    }
    openWorlds.add(world);
    worldsMade.add(world);
    if (options.background) {
        world.startBackground();
    }
    return world;
}

/** Every world made since the last check, open or closed */
function worldsToCheck() {
    return [...worldsMade];
}

/**
 * The check a test must pass besides its own assertions, for every world it made: what is ready
 * runs first (a callback that was about to throw still throws), then no context may have an error
 * the test didn't claim and no storage rule may be unused. Returns the problems as texts.
 */
async function checkWorlds({ close }) {
    const problems = [];
    for (const world of worldsMade) {
        try {
            await world.loaded();
            if (!world.closed) {
                await world.settle();
            }
            world.verify();
        } catch (error) {
            problems.push(error.message);
        }
        if (close) {
            world.close();
        }
    }
    if (close) {
        worldsMade.clear();
    }
    return problems;
}

module.exports = { createWorld, worldsToCheck, checkWorlds, REPO_ROOT, DEFAULT_NOW };
