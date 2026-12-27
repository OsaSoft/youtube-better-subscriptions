/**
 * Browser API Mock Factory
 * Creates mocks for browser.storage.sync, browser.storage.local, browser.runtime and browser.i18n
 */

const fs = require('fs');
const path = require('path');

const LOCALES_DIR = path.join(__dirname, '../../_locales');

// read once per test file: every test gets a new mock
const messagesCache = new Map();
function readMessages(locale) {
    if (!messagesCache.has(locale)) {
        messagesCache.set(locale, JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, locale, 'messages.json'), 'utf8')));
    }
    return messagesCache.get(locale);
}

// One message with its placeholders filled in, as browsers do: each $NAME$ (any case) becomes its
// placeholder's content, then $1..$9 in the result become the substitutions and $$ a literal $.
function formatMessage(entry, substitutions) {
    const subs = substitutions == null ? [] : (Array.isArray(substitutions) ? substitutions : [substitutions]);
    const placeholders = {};
    for (const [name, placeholder] of Object.entries(entry.placeholders || {})) {
        placeholders[name.toLowerCase()] = placeholder.content;
    }
    const expanded = entry.message.replace(/\$([A-Za-z0-9_@]+)\$/g, (match, name) => {
        const content = placeholders[name.toLowerCase()];
        return content === undefined ? match : content;
    });
    return expanded.replace(/\$(\$|[1-9])/g, (match, ref) => {
        if (ref === '$') {
            return '$';
        }
        const value = subs[Number(ref) - 1];
        return value === undefined ? '' : String(value);
    });
}

/**
 * browser.i18n backed by _locales: the locale's messages, English for keys it lacks, and "" for
 * unknown keys, as in the browser. Stateless, so a context that keeps an older mock still works.
 */
function createI18nMock(locale = 'en') {
    const english = readMessages('en');
    const messages = locale === 'en' ? english : readMessages(locale);
    const lookup = (key) => {
        const lower = String(key).toLowerCase();
        for (const source of [messages, english]) {
            const found = Object.keys(source).find(name => name.toLowerCase() === lower);
            if (found) {
                return source[found];
            }
        }
        return null;
    };
    return {
        getMessage: jest.fn((key, substitutions) => {
            const entry = lookup(key);
            return entry ? formatMessage(entry, substitutions) : '';
        }),
        getUILanguage: jest.fn(() => locale),
    };
}

function createStorageMock() {
    let syncStore = {};
    let localStore = {};
    const changeListeners = [];

    const filterStore = (store, keys) => {
        if (keys === null) {
            return { ...store };
        }
        if (typeof keys === 'string') {
            return keys in store ? { [keys]: store[keys] } : {};
        }
        if (Array.isArray(keys)) {
            const result = {};
            for (const key of keys) {
                if (key in store) {
                    result[key] = store[key];
                }
            }
            return result;
        }
        // Object with default values
        const result = {};
        for (const key in keys) {
            result[key] = key in store ? store[key] : keys[key];
        }
        return result;
    };

    return {
        storage: {
            sync: {
                get: jest.fn((keys, callback) => {
                    const result = filterStore(syncStore, keys);
                    if (callback) {
                        callback(result);
                        return;
                    }
                    return Promise.resolve(result);
                }),
                set: jest.fn((items, callback) => {
                    const oldItems = { ...syncStore };
                    Object.assign(syncStore, items);

                    // Notify change listeners
                    const changes = {};
                    for (const key in items) {
                        changes[key] = {
                            oldValue: oldItems[key],
                            newValue: items[key]
                        };
                    }
                    for (const listener of changeListeners) {
                        listener(changes, 'sync');
                    }

                    if (callback) {
                        callback();
                        return;
                    }
                    return Promise.resolve();
                }),
                remove: jest.fn((keys, callback) => {
                    const keysArray = Array.isArray(keys) ? keys : [keys];
                    for (const key of keysArray) {
                        delete syncStore[key];
                    }
                    if (callback) {
                        callback();
                        return;
                    }
                    return Promise.resolve();
                }),
                clear: jest.fn((callback) => {
                    syncStore = {};
                    if (callback) {
                        callback();
                        return;
                    }
                    return Promise.resolve();
                })
            },
            local: {
                get: jest.fn((keys, callback) => {
                    const result = filterStore(localStore, keys);
                    if (callback) {
                        callback(result);
                        return;
                    }
                    return Promise.resolve(result);
                }),
                set: jest.fn((items, callback) => {
                    Object.assign(localStore, items);
                    if (callback) {
                        callback();
                        return;
                    }
                    return Promise.resolve();
                }),
                remove: jest.fn((keys, callback) => {
                    const keysArray = Array.isArray(keys) ? keys : [keys];
                    for (const key of keysArray) {
                        delete localStore[key];
                    }
                    if (callback) {
                        callback();
                        return;
                    }
                    return Promise.resolve();
                }),
                clear: jest.fn((callback) => {
                    localStore = {};
                    if (callback) {
                        callback();
                        return;
                    }
                    return Promise.resolve();
                })
            },
            onChanged: {
                addListener: jest.fn((callback) => {
                    changeListeners.push(callback);
                }),
                removeListener: jest.fn((callback) => {
                    const index = changeListeners.indexOf(callback);
                    if (index > -1) {
                        changeListeners.splice(index, 1);
                    }
                })
            }
        },
        runtime: {
            getURL: jest.fn((path) => `chrome-extension://test-extension-id/${path}`),
            sendMessage: jest.fn(() => Promise.resolve()),
            onMessage: {
                addListener: jest.fn(),
                removeListener: jest.fn()
            },
            id: 'test-extension-id',
            onInstalled: { addListener: jest.fn() },
            onStartup: { addListener: jest.fn() },
            lastError: null,
            getManifest: jest.fn(() => ({ version: '1.0.0' }))
        },
        alarms: {
            create: jest.fn(),
            clear: jest.fn(),
            onAlarm: { addListener: jest.fn() }
        },
        i18n: createI18nMock(),
        // Helper methods for tests
        _getSyncStore: () => syncStore,
        _getLocalStore: () => localStore,
        _setSyncStore: (data) => { syncStore = { ...data }; },
        _setLocalStore: (data) => { localStore = { ...data }; },
        _clearStores: () => {
            syncStore = {};
            localStore = {};
        },
        _triggerStorageChange: (changes, areaName) => {
            for (const listener of changeListeners) {
                listener(changes, areaName);
            }
        },
        _setLastError: function(message) {
            this.runtime.lastError = message ? { message } : null;
        },
        _clearLastError: function() {
            this.runtime.lastError = null;
        }
    };
}

module.exports = { createStorageMock, createI18nMock };
