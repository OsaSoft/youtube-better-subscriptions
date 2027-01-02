/**
 * The extension API one context sees (`chrome`, and `browser` in Firefox): storage, runtime, i18n
 * and, outside content scripts, tabs. Messages are routed between the contexts of the world.
 *
 * Calls take a callback or return a promise, as in Manifest V3. Not modelled: ports
 * (runtime.connect), the extensionId and options arguments of sendMessage, frames (every tab has
 * one top-level frame), and any API the extension doesn't use.
 */

const fs = require('fs');
const path = require('path');

const NO_RECEIVER = 'Could not establish connection. Receiving end does not exist.';
const PORT_CLOSED = 'The message port closed before a response was received.';
const CHANNEL_CLOSED = 'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received';

// --- i18n, from the checkout's _locales ---

const catalogCache = new Map();

function readCatalog(root, locale) {
    const file = path.join(root, '_locales', locale, 'messages.json');
    if (!catalogCache.has(file)) {
        let catalog = null;
        if (fs.existsSync(file)) {
            catalog = {};
            const messages = JSON.parse(fs.readFileSync(file, 'utf8'));
            for (const name of Object.keys(messages)) {
                catalog[name.toLowerCase()] = messages[name];
            }
        }
        catalogCache.set(file, catalog);
    }
    return catalogCache.get(file);
}

// As browsers do: each $NAME$ becomes its placeholder's content, then $1..$9 the substitutions and
// $$ a literal $
function formatMessage(entry, substitutions) {
    const subs = substitutions == null ? [] : (Array.isArray(substitutions) ? substitutions : [substitutions]);
    const placeholders = {};
    for (const name of Object.keys(entry.placeholders || {})) {
        placeholders[name.toLowerCase()] = entry.placeholders[name].content;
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

function createI18n(world) {
    const { root, locale, manifest } = world;
    // the browser's language, its base language, then the manifest's default
    const chain = [locale.replace('-', '_'), locale.split(/[-_]/)[0], manifest.default_locale || 'en']
        .filter((code, index, all) => all.indexOf(code) === index)
        .map(code => readCatalog(root, code))
        .filter(Boolean);
    return {
        getMessage(key, substitutions) {
            const name = String(key).toLowerCase();
            if (name === '@@extension_id') return world.extensionId;
            if (name === '@@ui_locale') return locale.replace('-', '_');
            for (const catalog of chain) {
                if (catalog[name]) {
                    return formatMessage(catalog[name], substitutions);
                }
            }
            return '';
        },
        getUILanguage: () => locale,
    };
}

// --- events ---

function createEvent() {
    const listeners = [];
    return {
        listeners,
        api: {
            addListener(fn) {
                if (typeof fn !== 'function') {
                    throw new TypeError('addListener needs a function');
                }
                if (!listeners.includes(fn)) {
                    listeners.push(fn);
                }
            },
            removeListener(fn) {
                const index = listeners.indexOf(fn);
                if (index !== -1) {
                    listeners.splice(index, 1);
                }
            },
            hasListener: fn => listeners.includes(fn),
        },
    };
}

// --- the API object ---

/**
 * @param {object} world
 * @param {object} context the context the API belongs to: {name, kind: "content"|"page"|"background",
 * tab (content scripts), url(), parse, newPromise, newError, withLastError, guard}
 */
function createExtensionApi(world, context) {
    const { clock } = world;
    const onMessage = createEvent();
    const onInstalled = createEvent();
    const onStartup = createEvent();
    const onAlarm = createEvent();
    context.messageListeners = onMessage.listeners;
    context.installedListeners = onInstalled.listeners;
    context.startupListeners = onStartup.listeners;
    context.alarmListeners = onAlarm.listeners;

    // Answers an API call as a later task: through the callback, or the returned promise
    function answerLater(label, callback, compute) {
        let settle;
        const promise = callback ? undefined : context.newPromise((resolve, reject) => {
            settle = { resolve, reject };
        });
        if (context.closed) {
            return promise;
        }
        clock.queueTask(context, label, () => {
            let json, error = null;
            try {
                json = compute();
            } catch (e) {
                error = e.message;
            }
            deliver(callback, settle, json, error);
        });
        return promise;
    }

    function deliver(callback, settle, json, error) {
        const value = json === undefined ? undefined : context.parse(json);
        if (callback) {
            context.withLastError(error, () => callback(value));
        } else if (error) {
            settle.reject(context.newError(error));
        } else {
            settle.resolve(value);
        }
    }

    function senderOf() {
        const sender = { id: world.extensionId, url: context.url(), origin: context.origin() };
        if (context.kind === 'content') {
            sender.tab = world.tabInfo(context.tab);
            sender.frameId = 0;
        }
        return JSON.stringify(sender);
    }

    // Sends a message to the given contexts. One response at most comes back: the first.
    function send(label, receiversOf, message, callback) {
        if (callback !== undefined && typeof callback !== 'function') {
            throw new TypeError(label + ': the last argument must be a function');
        }
        if (context.closed) {
            // a page that is gone can't reach the browser any more
            return callback ? undefined : context.newPromise(() => {});
        }
        const messageJson = JSON.stringify(message);
        if (messageJson === undefined) {
            throw new TypeError(label + ': the message must be JSON-serializable');
        }
        const senderJson = senderOf();
        let settle;
        const promise = callback ? undefined : context.newPromise((resolve, reject) => {
            settle = { resolve, reject };
        });
        const record = { from: context.name, to: [], message: JSON.parse(messageJson), response: undefined, error: null, answered: false };
        world.messages.push(record);

        let finished = false;
        // what to undo once the message is over: the receivers' close hooks
        const cleanups = [];
        const finish = (json, error) => {
            if (finished) {
                return;
            }
            finished = true;
            cleanups.splice(0).forEach(cleanup => cleanup());
            record.answered = true;
            record.error = error;
            record.response = json === undefined ? undefined : JSON.parse(json);
            clock.queueTask(context, label + ': response to ' + context.name, () => deliver(callback, settle, json, error));
        };

        clock.queueTask(null, label + ': dispatch from ' + context.name, () => {
            const channels = receiversOf()
                .filter(receiver => !receiver.closed && receiver.messageListeners.length > 0)
                // one channel per receiving context. It may answer while its listeners run, and
                // afterwards only if one of them asked for that (returned true, or a promise)
                .map(receiver => ({ receiver, dispatched: false, keepOpen: false, gone: false }));
            if (channels.length === 0) {
                finish(undefined, NO_RECEIVER);
                return;
            }
            // Once every receiver has had the message: answered already, still to be answered by a
            // channel kept open, or nobody will
            const conclude = () => {
                if (finished || channels.some(channel => !channel.dispatched && !channel.gone)) {
                    return;
                }
                if (channels.some(channel => channel.keepOpen && !channel.gone)) {
                    return;
                }
                if (channels.some(channel => channel.keepOpen)) {
                    // promised an answer and went away
                    finish(undefined, CHANNEL_CLOSED);
                } else {
                    finish(undefined, callback ? PORT_CLOSED : null);
                }
            };
            for (const channel of channels) {
                const { receiver } = channel;
                record.to.push(receiver.name);
                const sendResponse = value => {
                    if (finished || channel.gone || (channel.dispatched && !channel.keepOpen)) {
                        return;
                    }
                    finish(JSON.stringify(value), null);
                };
                const onClose = () => {
                    channel.gone = true;
                    conclude();
                };
                receiver.closeHooks.push(onClose);
                cleanups.push(() => {
                    const index = receiver.closeHooks.indexOf(onClose);
                    if (index !== -1) {
                        receiver.closeHooks.splice(index, 1);
                    }
                });
                // not the receiver's task: it must be counted even if the receiver closes first
                clock.queueTask(null, label + ': message to ' + receiver.name, () => {
                    if (receiver.closed) {
                        conclude();
                        return;
                    }
                    for (const listener of [...receiver.messageListeners]) {
                        receiver.guard('runtime.onMessage listener', () => {
                            const result = listener(receiver.parse(messageJson), receiver.parse(senderJson), sendResponse);
                            if (result === true) {
                                channel.keepOpen = true;
                            } else if (world.promiseListeners && result && typeof result.then === 'function') {
                                channel.keepOpen = true;
                                result.then(sendResponse, error => {
                                    // like an answer: only while this context's channel is open
                                    if (!channel.gone) {
                                        finish(undefined, error && error.message ? error.message : String(error));
                                    }
                                });
                            }
                        });
                    }
                    channel.dispatched = true;
                    conclude();
                });
            }
        });
        return promise;
    }

    const runtime = {
        id: world.extensionId,
        getManifest: () => context.parse(JSON.stringify(world.manifest)),
        getURL: file => world.extensionBase + String(file).replace(/^\//, ''),
        // runtime.sendMessage(message[, callback]): to the extension's own pages and background, never
        // to content scripts and never back to the sender
        sendMessage(message, callback) {
            return send('runtime.sendMessage', () => world.wakeBackground('messageListeners').filter(other => other !== context && other.kind !== 'content'), message, callback);
        },
        onMessage: onMessage.api,
    };
    // undefined unless a callback is running for a call that failed; reading it counts as checking it
    Object.defineProperty(runtime, 'lastError', {
        enumerable: true,
        get: () => context.readLastError(),
    });

    const api = {
        runtime,
        storage: world.storage.attach(context),
        i18n: createI18n(world),
    };

    if (context.kind !== 'content') {
        // not available to content scripts
        runtime.onInstalled = onInstalled.api;
        runtime.onStartup = onStartup.api;
        runtime.openOptionsPage = callback => {
            if (context.closed) {
                return undefined;
            }
            world.optionsPageOpened++;
            return answerLater('runtime.openOptionsPage', callback, () => undefined);
        };
        if ((world.manifest.permissions || []).includes('alarms')) {
            api.alarms = {
                create: (name, info, callback) => answerLater('alarms.create', callback, () => world.setAlarm(name, info)),
                get: (name, callback) => answerLater('alarms.get', callback, () => JSON.stringify(world.alarms.find(alarm => alarm.name === name))),
                clear: (name, callback) => answerLater('alarms.clear', callback, () => JSON.stringify(world.clearAlarm(name))),
                onAlarm: onAlarm.api,
            };
        }
        api.tabs = {
            query(queryInfo, callback) {
                return answerLater('tabs.query', callback, () => JSON.stringify(world.tabs
                    .filter(tab => !tab.closed)
                    .filter(tab => !queryInfo || queryInfo.active === undefined || tab.active === queryInfo.active)
                    .map(tab => world.tabInfo(tab))));
            },
            get(tabId, callback) {
                return answerLater('tabs.get', callback, () => {
                    const tab = world.tabs.find(candidate => candidate.id === tabId && !candidate.closed);
                    if (!tab) {
                        throw new Error('No tab with id: ' + tabId + '.');
                    }
                    return JSON.stringify(world.tabInfo(tab));
                });
            },
            // recorded in world.createdTabs; the page is not opened (use world.openPage)
            create(properties, callback) {
                if (context.closed) {
                    return undefined;
                }
                const created = { id: world.nextTabId++, url: properties && properties.url, active: true, windowId: 1 };
                world.createdTabs.push(created);
                return answerLater('tabs.create', callback, () => JSON.stringify(created));
            },
            // tabs.sendMessage(tabId, message[, callback]): to the content script of that tab
            sendMessage(tabId, message, callback) {
                return send('tabs.sendMessage', () => world.contexts.filter(other => other.kind === 'content' && other.tab.id === tabId), message, callback);
            },
        };
    }
    return api;
}

module.exports = { createExtensionApi, NO_RECEIVER, PORT_CLOSED, CHANNEL_CLOSED };
