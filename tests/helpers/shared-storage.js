/**
 * Opt-in storage mock shared by several extension contexts (the settings page, YouTube tabs, the
 * history's writer in the background), closer
 * to the browsers than tests/mocks/browser-api.js:
 * - every call answers asynchronously, through its callback;
 * - storage.onChanged fires for set and remove, in both areas, in every context (the writer's too),
 *   with real {oldValue, newValue} records and only for the keys that changed;
 * - a chosen call can fail with runtime.lastError (faults), and a test can run code before a chosen
 *   call is applied, or after it is applied but before its caller hears back (hooks with after: true),
 *   e.g. a second context's loadWatchedVideos() between two steps of a clear;
 * - every change is logged with a snapshot of both stores, so a test can check invariants over all
 *   intermediate states.
 *
 * order: "events-first" delivers a change's onChanged events before the writer's callback (as the
 * browsers usually do); "callback-first" answers the callback in a microtask and delivers the events
 * in a later task, so a context can finish a read before it hears of an earlier change.
 *
 * runtime.sendMessage reaches the listeners of the other contexts; the context named "settings" is a page
 * of the extension's for its sender.url, "writer" the background, any other a YouTube tab.
 *
 * Each context is a vm context of its own with the given source files, like a page of the extension.
 * YBS_SOURCE_ROOT points the loader at another checkout (e.g. master's files, to see which tests fail
 * there).
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createI18nMock } = require('../mocks/browser-api');

const DEFAULT_ROOT = path.join(__dirname, '../..');

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function createSharedStorage({ sync = {}, local = {}, order = 'events-first' } = {}) {
    return {
        sync: clone(sync),
        local: clone(local),
        order,
        listeners: [], // {context, listener}
        messageListeners: [], // {context, listener}
        log: [], // {context, area, method, keys, changed, sync, local}
        calls: [], // {context, area, method, arg, seq}
        faults: [], // {match(call), message}
        hooks: [], // {match(call), fn(call)}
        seq: {}, // context -> number of calls so far
    };
}

function select(store, keys) {
    if (keys === null || keys === undefined) {
        return clone(store);
    }
    const out = {};
    if (typeof keys === 'string') {
        if (keys in store) out[keys] = clone(store[keys]);
        return out;
    }
    if (Array.isArray(keys)) {
        for (const key of keys) {
            if (key in store) out[key] = clone(store[key]);
        }
        return out;
    }
    for (const key in keys) {
        out[key] = key in store ? clone(store[key]) : clone(keys[key]);
    }
    return out;
}

function createSharedBrowser(shared, contextName) {
    const runtime = {
        lastError: null,
        getManifest: () => ({ version: '1.0.0' }),
        id: 'test',
        getURL: p => 'chrome-extension://test/' + p,
        sendMessage: message => new Promise((resolve, reject) => setTimeout(() => {
            const receivers = shared.messageListeners.filter(entry => entry.context !== contextName);
            if (receivers.length === 0) {
                reject(new Error('Could not establish connection. Receiving end does not exist.'));
                return;
            }
            const url = contextName === 'settings' ? runtime.getURL('pages/settings/settings.html') : 'https://www.youtube.com/';
            const answers = receivers.map(({ listener }) => listener(clone(message), { id: 'test', url }, value => setTimeout(() => resolve(clone(value)), 0)));
            if (!answers.includes(true)) {
                setTimeout(() => resolve(undefined), 0);
            }
        }, 0)),
        onMessage: {
            addListener: listener => shared.messageListeners.push({ context: contextName, listener }),
            removeListener() {},
        },
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
    };

    const answer = (callback, result, error) => {
        if (!callback) return;
        const run = () => {
            runtime.lastError = error ? { message: error } : null;
            try {
                callback(result);
            } finally {
                runtime.lastError = null;
            }
        };
        if (shared.order === 'callback-first') {
            Promise.resolve().then(run);
        } else {
            setTimeout(run, 0);
        }
    };

    const notify = (changes, areaName) => {
        if (Object.keys(changes).length === 0) return;
        for (const { listener } of [...shared.listeners]) {
            setTimeout(() => listener(clone(changes), areaName), 0);
        }
    };

    const apply = (call) => {
        const { area, method, arg } = call;
        const store = shared[area];
        if (method === 'get') {
            return select(store, arg);
        }
        const changes = {};
        if (method === 'set') {
            for (const key in arg) {
                const oldValue = store[key];
                const newValue = clone(arg[key]);
                if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) {
                    changes[key] = oldValue === undefined ? { newValue } : { oldValue: clone(oldValue), newValue };
                }
                store[key] = newValue;
            }
        } else if (method === 'remove') {
            for (const key of [].concat(arg)) {
                if (key in store) {
                    changes[key] = { oldValue: clone(store[key]) };
                    delete store[key];
                }
            }
        }
        shared.log.push({
            context: contextName, area, method, keys: Object.keys(arg && method === 'set' ? arg : {}).concat(method === 'remove' ? [].concat(arg) : []),
            changed: Object.keys(changes), sync: clone(shared.sync), local: clone(shared.local),
        });
        notify(changes, area);
        return undefined;
    };

    const call = (area, method, arg, callback) => {
        shared.seq[contextName] = (shared.seq[contextName] || 0) + 1;
        const record = { context: contextName, area, method, arg: clone(arg), seq: shared.seq[contextName] };
        shared.calls.push(record);
        Promise.resolve().then(async () => {
            const runHook = async after => {
                const hookIndex = shared.hooks.findIndex(hook => Boolean(hook.after) === after && hook.match(record));
                if (hookIndex !== -1) {
                    const [hook] = shared.hooks.splice(hookIndex, 1);
                    await hook.fn(record);
                }
            };
            await runHook(false);
            const faultIndex = shared.faults.findIndex(fault => fault.match(record));
            if (faultIndex !== -1) {
                const [fault] = shared.faults.splice(faultIndex, 1);
                answer(callback, undefined, fault.message);
                return;
            }
            const result = apply(record);
            // an "after" hook runs once the call is applied, before the caller gets the answer
            await runHook(true);
            answer(callback, result, null);
        });
    };

    const area = name => ({
        get: (keys, callback) => call(name, 'get', keys === undefined ? null : keys, callback),
        set: (items, callback) => call(name, 'set', items, callback),
        remove: (keys, callback) => call(name, 'remove', keys, callback),
    });

    return {
        storage: {
            sync: { ...area('sync'), QUOTA_BYTES: 102400 },
            local: area('local'),
            onChanged: {
                addListener: listener => shared.listeners.push({ context: contextName, listener }),
                removeListener: listener => {
                    const index = shared.listeners.findIndex(entry => entry.listener === listener);
                    if (index !== -1) shared.listeners.splice(index, 1);
                },
            },
        },
        runtime,
        i18n: createI18nMock(),
        tabs: { create() {} },
        alarms: { create() {}, clear() {}, onAlarm: { addListener() {} } },
    };
}

/**
 * Loads the given source files into one new vm context that uses the shared storage.
 * @returns {{name, context, browser, run(code), get(name)}}
 */
function loadSharedContext(shared, name, files, { settings = {}, root = process.env.YBS_SOURCE_ROOT || DEFAULT_ROOT } = {}) {
    const browser = createSharedBrowser(shared, name);
    const context = {
        console, document, window, setTimeout, clearTimeout, setInterval, clearInterval,
        Date, Promise, JSON, Object, Array, Error, ReferenceError, TypeError, Number, Math, Set, Map,
        Intl, URL, browser, settings: { ...settings },
    };
    vm.createContext(context);
    for (const file of files) {
        // the files under test may come from another checkout; util.js always from this one's root
        const fileRoot = fs.existsSync(path.join(root, file)) ? root : DEFAULT_ROOT;
        const filename = path.join(fileRoot, file);
        vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    }
    const run = code => vm.runInContext(code, context);
    return { name, context, browser, run, get: binding => run(binding) };
}

// Lets outstanding callbacks, events and the work they start settle
async function settle(rounds = 30) {
    for (let i = 0; i < rounds; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
}

module.exports = { createSharedStorage, createSharedBrowser, loadSharedContext, settle, clone };
