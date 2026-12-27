/**
 * The extension's storage (storage.sync and storage.local of one browser profile), shared by every
 * context of a world.
 *
 * Every call goes through three stages, each a task of its own on the world's queue, so other
 * contexts' work can land in between as it does across processes in a browser:
 *
 *   apply   the browser carries the operation out: a read takes its snapshot, a write is checked
 *           against the quotas and changes the store (or fails as a whole)
 *   event   storage.onChanged is delivered to one context (one task per context)
 *   answer  the caller's callback runs, or its promise settles
 *
 * Events come before the answer by default (order: "events-first"), as browsers usually do;
 * "answer-first" delivers the answer first. A test can hold, drop or fail single operations at each
 * stage with rules (see hold(), drop(), fail()).
 *
 * Limits, read from the documentation on 2026-12-25:
 *   https://developer.chrome.com/docs/extensions/reference/api/storage
 *   https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/storage/sync
 * Both browsers: sync holds 102,400 bytes in total, 8,192 per item and 512 items, "as measured by
 * the JSON stringification of every value plus every key's length". Chrome also limits sync to 120
 * write operations a minute and 1,800 an hour, and local to 10,485,760 bytes. Firefox documents no
 * write limit, and its local storage follows the IndexedDB limits (not modelled: no limit).
 */

const SYNC_LIMITS = Object.freeze({
    QUOTA_BYTES: 102400,
    QUOTA_BYTES_PER_ITEM: 8192,
    MAX_ITEMS: 512,
    MAX_WRITE_OPERATIONS_PER_MINUTE: 120,
    MAX_WRITE_OPERATIONS_PER_HOUR: 1800,
});
const LOCAL_LIMITS = Object.freeze({ QUOTA_BYTES: 10485760 });

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const STAGES = ['apply', 'event', 'answer'];
const MATCH_KEYS = ['stage', 'context', 'area', 'method', 'key', 'form', 'to', 'nth', 'times', 'where'];

function utf8Bytes(text) {
    return Buffer.byteLength(text, 'utf8');
}

// The bytes an item counts against the quotas: its key plus its value as JSON, in UTF-8.
// Chrome measures the JSON its own serializer writes (base::WriteJson in Chromium's
// components/value_store/quota_enforcer.cc), which escapes "<" as \u003C and the line separators
// U+2028 and U+2029 as \u2028 and \u2029: six bytes each, where JSON.stringify writes one and three.
function itemBytes(key, json, flavour = 'chrome') {
    let bytes = utf8Bytes(key) + utf8Bytes(json);
    if (flavour === 'chrome') {
        for (const character of json) {
            if (character === '<') {
                bytes += 5;
            } else if (character === '\u2028' || character === '\u2029') {
                bytes += 3;
            }
        }
    }
    return bytes;
}

// Whether two values, as JSON texts, are the same value: arrays in order, objects whatever the order
// of their properties (browsers compare the stored values, not their texts)
function sameValue(jsonA, jsonB) {
    if (jsonA === jsonB) {
        return true;
    }
    if (jsonA === undefined || jsonB === undefined) {
        return false;
    }
    const sorted = value => {
        if (Array.isArray(value)) {
            return value.map(sorted);
        }
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
        }
        return value;
    };
    return JSON.stringify(sorted(JSON.parse(jsonA))) === JSON.stringify(sorted(JSON.parse(jsonB)));
}

function quotaMessage(flavour, limit) {
    if (flavour === 'firefox') {
        return 'QuotaExceededError: storage.sync API call exceeded its quota limitations.';
    }
    if (limit === 'MAX_WRITE_OPERATIONS_PER_MINUTE' || limit === 'MAX_WRITE_OPERATIONS_PER_HOUR') {
        return 'This request exceeds the ' + limit + ' quota.';
    }
    return limit + ' quota exceeded';
}

function createArea(name, initial, flavour) {
    const area = { name, flavour, items: new Map(), bytes: new Map(), totalBytes: 0 };
    for (const key of Object.keys(initial || {})) {
        putItem(area, key, JSON.stringify(initial[key]));
    }
    return area;
}

function putItem(area, key, json) {
    const bytes = itemBytes(key, json, area.flavour);
    area.totalBytes += bytes - (area.bytes.get(key) || 0);
    area.items.set(key, json);
    area.bytes.set(key, bytes);
}

function deleteItem(area, key) {
    area.totalBytes -= area.bytes.get(key) || 0;
    area.items.delete(key);
    area.bytes.delete(key);
}

// {"key": <json>, ...} as one JSON text, so each realm parses its own copy
function jsonOf(entries) {
    return '{' + entries.map(([key, json]) => JSON.stringify(key) + ':' + json).join(',') + '}';
}

function snapshot(area) {
    return JSON.parse(jsonOf([...area.items]));
}

/**
 * @param {object} options
 * @param {object} options.clock the world's clock (lib/clock.js)
 * @param {"chrome"|"firefox"} options.flavour
 * @param {object} [options.sync] initial content of storage.sync
 * @param {object} [options.local] initial content of storage.local
 * @param {"events-first"|"answer-first"} [options.order]
 * @param {boolean} [options.eventsPerKey] one onChanged event per changed key of an operation
 * @param {function} [options.beforeEvent] called when a change is about to be announced (the world
 * starts a stopped background for it)
 */
function createStorage({ clock, flavour, sync, local, order = 'events-first', eventsPerKey = false, beforeEvent = () => {} }) {
    const areas = { sync: createArea('sync', sync, flavour), local: createArea('local', local, flavour) };
    const contexts = []; // {context, listeners: [{area, fn}]}
    const ops = [];
    const rules = [];
    // Chrome's write quota, as Chromium's QuotaService keeps it: per API function (set, remove and
    // clear each have their own), for all contexts together, a bucket of tokens that refills a fixed
    // time after its first use
    const writeBuckets = {};
    const bucketsFor = method => {
        if (!writeBuckets[method]) {
            writeBuckets[method] = [
                { limit: 'MAX_WRITE_OPERATIONS_PER_MINUTE', tokens: 0, expires: -Infinity, interval: MINUTE },
                { limit: 'MAX_WRITE_OPERATIONS_PER_HOUR', tokens: 0, expires: -Infinity, interval: HOUR },
            ];
        }
        return writeBuckets[method];
    };
    let nextOpId = 1;
    const control = { order, eventsPerKey };

    // --- rules ---

    function addRule(action, match, extra = {}) {
        if (!match || typeof match !== 'object') {
            throw new TypeError('A storage rule needs a match object, e.g. {context: "tabA", area: "sync", method: "set"}');
        }
        for (const key of Object.keys(match)) {
            if (!MATCH_KEYS.includes(key)) {
                throw new TypeError('Unknown key in a storage rule: ' + key + ' (known: ' + MATCH_KEYS.join(', ') + ')');
            }
        }
        const stage = match.stage || 'apply';
        if (!STAGES.includes(stage)) {
            throw new TypeError('Unknown stage in a storage rule: ' + stage);
        }
        if (action === 'fail' && stage !== 'apply') {
            throw new TypeError('Only the apply stage can fail an operation');
        }
        if (match.to !== undefined && stage !== 'event') {
            throw new TypeError('"to" names the context an event goes to: it needs stage "event"');
        }
        const rule = {
            action, stage, match, seen: 0, used: 0, held: [],
            nth: match.nth === undefined ? 1 : match.nth,
            times: match.times === undefined ? 1 : match.times,
            ...extra,
        };
        rules.push(rule);
        return rule;
    }

    function matches(rule, op, to, eventKeys) {
        const { match } = rule;
        if (match.context !== undefined && match.context !== op.context) return false;
        if (match.area !== undefined && match.area !== op.area) return false;
        if (match.method !== undefined && match.method !== op.method) return false;
        if (match.form !== undefined && match.form !== op.form) return false;
        if (match.to !== undefined && match.to !== to) return false;
        if (match.key === null) {
            // the whole area: get(null), clear(), and the events of a clear()
            if (op.keys !== null) return false;
        } else if (match.key !== undefined) {
            const keys = eventKeys || op.keys;
            if (!(keys && keys.includes(match.key))) return false;
        }
        if (match.where !== undefined && !match.where(op)) return false;
        return true;
    }

    // The rule that acts on this step, if any: the first one, in the order the test made them, that
    // matches and still has turns left
    function ruleFor(stage, op, to, eventKeys) {
        // every rule that matches counts this occurrence, whichever of them acts on it
        let acting = null;
        for (const rule of rules) {
            if (rule.stage !== stage || !matches(rule, op, to, eventKeys)) {
                continue;
            }
            rule.seen++;
            if (!acting && rule.seen >= rule.nth && rule.used < rule.times) {
                acting = rule;
            }
        }
        if (acting) {
            acting.used++;
        }
        return acting;
    }

    // Runs `proceed` now, or as the rule says: held until released, or never
    function gate(stage, op, to, eventKeys, proceed, fail) {
        const rule = ruleFor(stage, op, to, eventKeys);
        if (!rule) {
            proceed();
            return;
        }
        op.history.push(stage + (to ? ':' + to : '') + ' ' + rule.action);
        if (rule.action === 'drop') {
            return;
        }
        if (rule.action === 'fail') {
            fail(rule.message);
            return;
        }
        rule.held.push({ op, to, proceed, fail });
    }

    function gateHandle(rule) {
        const take = () => rule.held.splice(0);
        return {
            // the operations waiting at this gate, oldest first
            get held() { return rule.held.map(entry => entry.op); },
            // how many operations the rule has acted on so far
            get count() { return rule.used; },
            // lets the held operations go on, in the order they arrived; each continues as a new task
            release() {
                const entries = take();
                for (const entry of entries) {
                    clock.queueTask(null, 'storage: released ' + describe(entry.op), entry.proceed);
                }
                return entries.map(entry => entry.op);
            },
            // answers the held operations with an error instead of applying them (apply stage only)
            fail(message = 'Injected storage failure') {
                if (rule.stage !== 'apply') {
                    throw new TypeError('Only an operation held before it is applied can fail');
                }
                const entries = take();
                for (const entry of entries) {
                    clock.queueTask(null, 'storage: failed ' + describe(entry.op), () => entry.fail(message));
                }
                return entries.map(entry => entry.op);
            },
            // forgets the held operations: they never continue
            drop() {
                return take().map(entry => entry.op);
            },
        };
    }

    function describe(op) {
        return op.context + ' ' + op.area + '.' + op.method + '(' + (op.keys === null ? '' : op.keys.join(',')) + ')';
    }

    // --- the three stages ---

    function start(context, areaName, method, keys, payload, callback) {
        if (context.closed) {
            // a page that is gone can't reach the browser any more
            return callback ? undefined : context.newPromise(() => {});
        }
        const op = {
            id: nextOpId++, context: context.name, area: areaName, method, keys,
            form: callback ? 'callback' : 'promise',
            // what a write asked for, as plain data: {key: value} for set
            items: method === 'set' ? JSON.parse(jsonOf(payload)) : undefined,
            applied: false, answered: false, error: null, changed: [], history: [],
            at: clock.now(),
        };
        ops.push(op);

        let settle;
        const promise = callback ? undefined : context.newPromise((resolve, reject) => {
            settle = { resolve, reject };
        });

        const answer = (resultJson, error) => {
            gate('answer', op, undefined, undefined, () => {
                clock.queueTask(context, 'storage answer: ' + describe(op), () => {
                    op.answered = true;
                    const result = resultJson === undefined ? undefined : context.parse(resultJson);
                    if (callback) {
                        context.withLastError(error, () => callback(result));
                    } else if (error) {
                        settle.reject(context.newError(error));
                    } else {
                        settle.resolve(result);
                    }
                });
            }, () => {});
        };

        const fail = message => {
            op.error = message;
            answer(undefined, message);
        };

        clock.queueTask(null, 'storage apply: ' + describe(op), () => {
            gate('apply', op, undefined, undefined, () => apply(op, areaName, method, keys, payload, answer), fail);
        });
        return promise;
    }

    function apply(op, areaName, method, keys, payload, answer) {
        const area = areas[areaName];
        if (method === 'get') {
            op.applied = true;
            answer(read(area, keys, payload), null);
            return;
        }
        if (method === 'getBytesInUse') {
            op.applied = true;
            const selected = keys === null ? [...area.bytes.keys()] : keys;
            answer(String(selected.reduce((sum, key) => sum + (area.bytes.get(key) || 0), 0)), null);
            return;
        }

        const error = checkWrite(area, method, payload);
        if (error) {
            op.error = error;
            answer(undefined, error);
            return;
        }
        const changes = write(area, method, keys, payload);
        op.applied = true;
        op.changed = changes.map(([key]) => key);

        const deliver = () => notify(op, areaName, changes);
        if (control.order === 'answer-first') {
            answer(undefined, null);
            deliver();
        } else {
            deliver();
            answer(undefined, null);
        }
    }

    function read(area, keys, defaults) {
        if (keys === null) {
            return jsonOf([...area.items]);
        }
        const entries = [];
        for (const key of keys) {
            if (area.items.has(key)) {
                entries.push([key, area.items.get(key)]);
            } else if (defaults && defaults.has(key)) {
                entries.push([key, defaults.get(key)]);
            }
        }
        return jsonOf(entries);
    }

    // The error a write fails with, or null. A write over a quota fails as a whole.
    function checkWrite(area, method, payload) {
        if (area.name === 'sync' && flavour === 'chrome') {
            // every write call counts, also one that then fails
            const now = clock.now();
            // one after the other: a call the hourly limit refuses has used a token of the minute's
            for (const bucket of bucketsFor(method)) {
                if (now > bucket.expires) {
                    bucket.tokens = SYNC_LIMITS[bucket.limit];
                    bucket.expires = now + bucket.interval;
                }
                if (bucket.tokens <= 0) {
                    return quotaMessage(flavour, bucket.limit);
                }
                bucket.tokens--;
            }
        }
        if (method !== 'set') {
            return null;
        }
        const limits = area.name === 'sync' ? SYNC_LIMITS : (flavour === 'chrome' ? LOCAL_LIMITS : null);
        if (!limits) {
            return null;
        }
        let totalBytes = area.totalBytes;
        let count = area.items.size;
        for (const [key, json] of payload) {
            const bytes = itemBytes(key, json, flavour);
            if (limits.QUOTA_BYTES_PER_ITEM !== undefined && bytes > limits.QUOTA_BYTES_PER_ITEM) {
                return quotaMessage(flavour, 'QUOTA_BYTES_PER_ITEM');
            }
            totalBytes += bytes - (area.bytes.get(key) || 0);
            if (!area.items.has(key)) {
                count++;
            }
        }
        if (totalBytes > limits.QUOTA_BYTES) {
            return quotaMessage(flavour, 'QUOTA_BYTES');
        }
        if (limits.MAX_ITEMS !== undefined && count > limits.MAX_ITEMS) {
            return quotaMessage(flavour, 'MAX_ITEMS');
        }
        return null;
    }

    // Changes the store and returns [[key, oldJson|undefined, newJson|undefined]] for the event
    function write(area, method, keys, payload) {
        const changes = [];
        if (method === 'set') {
            for (const [key, json] of payload) {
                const old = area.items.get(key);
                // Firefox reports every key of a set(), changed or not
                if (!sameValue(old, json) || flavour === 'firefox') {
                    changes.push([key, old, json]);
                }
                putItem(area, key, json);
            }
        } else {
            for (const key of method === 'clear' ? [...area.items.keys()] : keys) {
                if (area.items.has(key)) {
                    changes.push([key, area.items.get(key), undefined]);
                    deleteItem(area, key);
                }
            }
        }
        return changes;
    }

    function changesJson(changes) {
        return jsonOf(changes.map(([key, oldJson, newJson]) => [key, '{' + [
            oldJson === undefined ? null : '"oldValue":' + oldJson,
            newJson === undefined ? null : '"newValue":' + newJson,
        ].filter(Boolean).join(',') + '}']));
    }

    function notify(op, areaName, changes) {
        if (changes.length === 0) {
            return;
        }
        beforeEvent();
        const events = control.eventsPerKey ? changes.map(change => [change]) : [changes];
        for (const event of events) {
            const json = changesJson(event);
            const eventKeys = event.map(([key]) => key);
            // the contexts open when the change was made
            for (const entry of [...contexts]) {
                gate('event', op, entry.context.name, eventKeys, () => {
                    clock.queueTask(entry.context, 'storage.onChanged to ' + entry.context.name + ': ' + describe(op), () => {
                        for (const listener of [...entry.listeners]) {
                            if (listener.area !== null && listener.area !== areaName) {
                                continue;
                            }
                            entry.context.guard('storage.onChanged listener', () => {
                                if (listener.area === null) {
                                    listener.fn(entry.context.parse(json), areaName);
                                } else {
                                    listener.fn(entry.context.parse(json));
                                }
                            });
                        }
                    });
                }, () => {});
            }
        }
    }

    // --- the API a context sees ---

    function normalizeKeys(keys, method) {
        if (keys === null || keys === undefined) {
            if (method === 'remove') {
                throw new TypeError('storage.remove needs a key or a list of keys');
            }
            return { keys: null };
        }
        if (typeof keys === 'string') {
            return { keys: [keys] };
        }
        if (Array.isArray(keys)) {
            if (!keys.every(key => typeof key === 'string')) {
                throw new TypeError('storage.' + method + ': keys must be strings');
            }
            return { keys: [...keys] };
        }
        if (typeof keys === 'object' && method === 'get') {
            // {key: default}
            const defaults = new Map();
            for (const key of Object.keys(keys)) {
                const json = JSON.stringify(keys[key]);
                if (json !== undefined) {
                    defaults.set(key, json);
                }
            }
            return { keys: Object.keys(keys), defaults };
        }
        throw new TypeError('storage.' + method + ': invalid keys');
    }

    function callbackOf(value, method) {
        if (value !== undefined && value !== null && typeof value !== 'function') {
            throw new TypeError('storage.' + method + ': the callback must be a function');
        }
        return value || undefined;
    }

    function areaApi(context, areaName, entry) {
        const api = {
            get(keys, callback) {
                if (typeof keys === 'function') {
                    callback = keys;
                    keys = null;
                }
                const normalized = normalizeKeys(keys, 'get');
                return start(context, areaName, 'get', normalized.keys, normalized.defaults, callbackOf(callback, 'get'));
            },
            getBytesInUse(keys, callback) {
                if (typeof keys === 'function') {
                    callback = keys;
                    keys = null;
                }
                return start(context, areaName, 'getBytesInUse', normalizeKeys(keys, 'getBytesInUse').keys, undefined, callbackOf(callback, 'getBytesInUse'));
            },
            set(items, callback) {
                if (!items || typeof items !== 'object' || Array.isArray(items)) {
                    throw new TypeError('storage.set needs an object of items');
                }
                // serialized now: what the caller does to the object afterwards doesn't reach the store
                const payload = [];
                for (const key of Object.keys(items)) {
                    const json = JSON.stringify(items[key]);
                    if (json !== undefined) {
                        payload.push([key, json]);
                    }
                }
                return start(context, areaName, 'set', payload.map(([key]) => key), payload, callbackOf(callback, 'set'));
            },
            remove(keys, callback) {
                return start(context, areaName, 'remove', normalizeKeys(keys, 'remove').keys, undefined, callbackOf(callback, 'remove'));
            },
            clear(callback) {
                return start(context, areaName, 'clear', null, undefined, callbackOf(callback, 'clear'));
            },
            onChanged: eventApi(entry, areaName),
        };
        // Chrome exposes its limits as properties; Firefox doesn't
        if (flavour === 'chrome') {
            Object.assign(api, areaName === 'sync' ? SYNC_LIMITS : LOCAL_LIMITS);
        }
        return api;
    }

    function eventApi(entry, areaName) {
        return {
            addListener(fn) {
                if (typeof fn !== 'function') {
                    throw new TypeError('onChanged.addListener needs a function');
                }
                if (!entry.listeners.some(listener => listener.fn === fn && listener.area === areaName)) {
                    entry.listeners.push({ area: areaName, fn });
                }
            },
            removeListener(fn) {
                const index = entry.listeners.findIndex(listener => listener.fn === fn && listener.area === areaName);
                if (index !== -1) {
                    entry.listeners.splice(index, 1);
                }
            },
            hasListener: fn => entry.listeners.some(listener => listener.fn === fn && listener.area === areaName),
        };
    }

    // The `storage` object of one context's extension API
    function attach(context) {
        const entry = { context, listeners: [] };
        contexts.push(entry);
        return {
            sync: areaApi(context, 'sync', entry),
            local: areaApi(context, 'local', entry),
            onChanged: eventApi(entry, null),
        };
    }

    function detach(context) {
        const index = contexts.findIndex(entry => entry.context === context);
        if (index !== -1) {
            contexts.splice(index, 1);
        }
    }

    return {
        attach,
        detach,
        /** Whether the context listens to storage.onChanged */
        isListening: context => contexts.some(entry => entry.context === context && entry.listeners.length > 0),
        limits: { sync: SYNC_LIMITS, local: LOCAL_LIMITS },

        // --- for tests ---

        /** A copy of storage.sync as it is now */
        get sync() { return snapshot(areas.sync); },
        /** A copy of storage.local as it is now */
        get local() { return snapshot(areas.local); },
        /** Bytes the area holds, as the quota counts them */
        bytesInUse: areaName => areas[areaName].totalBytes,
        /** "events-first" or "answer-first"; may be changed during a test */
        get order() { return control.order; },
        set order(value) {
            if (value !== 'events-first' && value !== 'answer-first') {
                throw new TypeError('order is "events-first" or "answer-first"');
            }
            control.order = value;
        },
        /** One onChanged event per changed key of an operation; may be changed during a test */
        get eventsPerKey() { return control.eventsPerKey; },
        set eventsPerKey(value) { control.eventsPerKey = Boolean(value); },

        /**
         * Puts items into an area directly: no quota check, no event, no operation logged. For the
         * state a test starts from.
         */
        seed(areaName, items) {
            for (const key of Object.keys(items)) {
                putItem(areas[areaName], key, JSON.stringify(items[key]));
            }
        },

        /**
         * A change made by another device, arriving through the browser's sync: storage.sync
         * changes and every context gets the event; nobody gets an answer. No quota check.
         * @param {{set?: object, remove?: string[]}} change
         */
        remoteChange({ set = {}, remove = [] }) {
            const payload = Object.keys(set).map(key => [key, JSON.stringify(set[key])]);
            const op = {
                id: nextOpId++, context: '(another device)', area: 'sync', method: 'remote',
                keys: payload.map(([key]) => key).concat(remove), form: null, items: JSON.parse(jsonOf(payload)),
                applied: true, answered: false, error: null, changed: [], history: [], at: clock.now(),
            };
            ops.push(op);
            const changes = [];
            for (const [key, json] of payload) {
                const old = areas.sync.items.get(key);
                if (!sameValue(old, json)) {
                    changes.push([key, old, json]);
                }
                putItem(areas.sync, key, json);
            }
            for (const key of remove) {
                if (areas.sync.items.has(key)) {
                    changes.push([key, areas.sync.items.get(key), undefined]);
                    deleteItem(areas.sync, key);
                }
            }
            op.changed = changes.map(([key]) => key);
            notify(op, 'sync', changes);
            return op;
        },

        /**
         * Every storage call made so far, oldest first: {id, context, area, method, keys, form,
         * items (set), applied, answered, error, changed, at}. `match` filters like a rule's match.
         */
        ops(match) {
            if (!match) {
                return [...ops];
            }
            const probe = { match };
            for (const key of Object.keys(match)) {
                if (!['context', 'area', 'method', 'key', 'form', 'where'].includes(key)) {
                    throw new TypeError('ops() filters by context, area, method, key, form or where, not ' + key);
                }
            }
            return ops.filter(op => matches(probe, op));
        },

        /**
         * Holds the matching operation at a stage until the returned gate releases it.
         * match: {stage: "apply" (default) | "answer" | "event", context, area, method, key, form,
         * to (event stage: the receiving context), where: op => boolean, nth: act from the nth match
         * on (default 1), times: how many operations to act on (default 1)}.
         * Returns {held, count, release(), fail(message), drop()}.
         */
        hold: match => gateHandle(addRule('hold', match)),
        /**
         * The matching operation fails: nothing is applied and the caller gets the error
         * (runtime.lastError in its callback, with undefined items for a get; a rejection for the
         * promise form).
         */
        fail: (match, message = 'Injected storage failure') => gateHandle(addRule('fail', match, { message })),
        /**
         * The matching step never happens. Stage "apply": the operation is lost before the browser
         * carries it out. "answer": it is carried out but the caller never hears. "event": that
         * context never gets the change event.
         */
        drop: match => gateHandle(addRule('drop', match)),

        /** Forgets the rules that matched nothing and the operations still held (see world.expectVerifyToFail) */
        forgetLoose() {
            for (const rule of [...rules]) {
                rule.held.length = 0;
                if (rule.used === 0) {
                    rules.splice(rules.indexOf(rule), 1);
                }
            }
        },

        /** What a test set up and never used, as texts: rules that matched nothing, operations still held */
        loose() {
            const problems = [];
            for (const rule of rules) {
                if (rule.used === 0) {
                    problems.push('storage rule never matched: ' + rule.action + ' ' + JSON.stringify(rule.match, (key, value) => typeof value === 'function' ? '[function]' : value));
                }
                for (const entry of rule.held) {
                    problems.push('storage operation still held at the end of the test: ' + describe(entry.op) + ' (' + rule.stage + '): release() or drop() it');
                }
            }
            return problems;
        },
    };
}

module.exports = { createStorage, SYNC_LIMITS, LOCAL_LIMITS, itemBytes };
