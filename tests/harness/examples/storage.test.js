/**
 * The harness's storage: asynchronous, with the browsers' limits and change events, and with
 * control over single operations. The contexts here are bare extension pages (world.openBlank()),
 * called through context.api as the extension's scripts call `chrome`.
 */

const { createWorld, SYNC_LIMITS, LOCAL_LIMITS, itemBytes } = require('..');

// lets every promise reaction that is ready run, without running any task of the world
async function microtasks() {
    for (let i = 0; i < 20; i++) {
        await Promise.resolve();
    }
}

// a string whose item (with this key) takes exactly `bytes` of the quota
const valueOfBytes = (key, bytes, character = 'x') => character.repeat((bytes - Buffer.byteLength(key) - 2) / Buffer.byteLength(character));

function listen(context, log = []) {
    context.api.storage.onChanged.addListener((changes, areaName) => log.push({ to: context.name, areaName, changes }));
    return log;
}

describe('calls are asynchronous', () => {
    test('a callback runs in a later task, never in the calling stack or its microtasks', async () => {
        const world = createWorld({ local: { a: 1 } });
        const page = world.openBlank();
        const calls = [];

        page.api.storage.local.get('a', items => calls.push(items));
        page.api.storage.local.set({ b: 2 }, () => calls.push('set'));
        expect(calls).toEqual([]);
        await microtasks();
        expect(calls).toEqual([]);
        expect(world.storage.local).toEqual({ a: 1 });

        await world.settle();
        expect(calls).toEqual([{ a: 1 }, 'set']);
        expect(world.storage.local).toEqual({ a: 1, b: 2 });
    });

    test('without a callback the call returns a promise of the context', async () => {
        const world = createWorld({ sync: { a: 1 } });
        const page = world.openBlank();
        let settled = false;

        const promise = page.api.storage.sync.get(['a', 'missing']);
        promise.then(() => { settled = true; });
        await microtasks();
        expect(settled).toBe(false);
        expect(promise).toBeInstanceOf(page.window.Promise);

        await world.settle();
        await expect(promise).resolves.toEqual({ a: 1 });
        expect(page.api.storage.sync.set({ b: 1 }, () => {})).toBeUndefined();
        await world.settle();
    });

    test('get takes a key, a list, defaults, null or nothing', async () => {
        const world = createWorld({ local: { a: 1, b: [2] } });
        const { local } = world.openBlank().api.storage;

        const results = [local.get('a'), local.get(['b', 'c']), local.get({ a: 0, c: 'default' }), local.get(null), local.get(), local.get([])];
        await world.settle();

        expect(await Promise.all(results)).toEqual([{ a: 1 }, { b: [2] }, { a: 1, c: 'default' }, { a: 1, b: [2] }, { a: 1, b: [2] }, {}]);
    });

    test('values are copies on the way in and on the way out', async () => {
        const world = createWorld();
        const { local } = world.openBlank().api.storage;
        const value = { list: [1] };

        local.set({ value });
        value.list.push(2);
        await world.settle();
        const first = local.get('value');
        await world.settle();
        (await first).value.list.push(3);
        const second = local.get('value');
        await world.settle();

        expect((await second).value).toEqual({ list: [1] });
        expect(world.storage.local.value).toEqual({ list: [1] });
    });
});

describe('the limits of storage.sync', () => {
    test('an item may take 8,192 bytes: its key plus its value as JSON, in UTF-8', async () => {
        const world = createWorld();
        const { sync } = world.openBlank().api.storage;
        const errors = {};
        const attempt = (name, key, value) => sync.set({ [key]: value }).then(() => { errors[name] = null; }, error => { errors[name] = error.message; });

        expect(itemBytes('k', JSON.stringify(valueOfBytes('k', 8192)))).toBe(8192);
        attempt('at the limit', 'k', valueOfBytes('k', 8192));
        attempt('one byte over', 'over', valueOfBytes('over', 8192) + 'x');
        // é is two bytes in the key and in the value
        attempt('multi-byte, at the limit', 'é', valueOfBytes('é', 8192, 'é'));
        attempt('multi-byte, over', 'éé', valueOfBytes('éé', 8192, 'é') + 'é');
        // a quote takes two bytes in JSON
        attempt('escaped, at the limit', 'q', '"'.repeat((8192 - 1 - 2) / 2) + 'x');
        attempt('escaped, over', 'qq', '"'.repeat(4095));
        await world.settle();

        expect(errors).toEqual({
            'at the limit': null,
            'one byte over': 'QUOTA_BYTES_PER_ITEM quota exceeded',
            'multi-byte, at the limit': null,
            'multi-byte, over': 'QUOTA_BYTES_PER_ITEM quota exceeded',
            'escaped, at the limit': null,
            'escaped, over': 'QUOTA_BYTES_PER_ITEM quota exceeded',
        });
        expect(Object.keys(world.storage.sync).sort()).toEqual(['k', 'q', 'é']);
    });

    test('102,400 bytes in total; a write over it fails as a whole and replacing an item gives its bytes back', async () => {
        const world = createWorld();
        const page = world.openBlank();
        const { sync } = page.api.storage;
        const events = listen(page);
        // 12 full items and one that fills the rest exactly
        const full = {};
        for (let i = 0; i < 12; i++) {
            full['item' + i] = valueOfBytes('item' + i, 8192);
        }
        sync.set(full);
        sync.set({ rest: valueOfBytes('rest', 102400 - 12 * 8192) });
        await world.settle();
        expect(world.storage.bytesInUse('sync')).toBe(SYNC_LIMITS.QUOTA_BYTES);
        events.length = 0;

        const errors = [];
        const note = error => errors.push(error.message);
        // one small item more
        sync.set({ extra: '' }).catch(note);
        // a write that frees 8,180 bytes and needs 8,192: over as a whole, so none of it is stored
        sync.set({ item0: 'small', big: valueOfBytes('big', 8192) }).catch(note);
        await world.settle();
        expect(errors).toEqual(['QUOTA_BYTES quota exceeded', 'QUOTA_BYTES quota exceeded']);
        expect(world.storage.sync.item0).toHaveLength(8192 - 5 - 2);
        expect(world.storage.sync).not.toHaveProperty('big');
        expect(world.storage.sync).not.toHaveProperty('extra');
        expect(events).toEqual([]);

        // replacing an item by one of the same size fits: the old one's bytes are given back
        sync.set({ item1: valueOfBytes('item1', 8192, 'y') }).catch(note);
        await world.settle();
        expect(errors).toHaveLength(2);
        expect(world.storage.sync.item1[0]).toBe('y');
        expect(world.storage.bytesInUse('sync')).toBe(SYNC_LIMITS.QUOTA_BYTES);
    });

    test('512 items', async () => {
        const world = createWorld();
        const { sync } = world.openBlank().api.storage;
        const items = {};
        for (let i = 0; i < 512; i++) {
            items['k' + i] = i;
        }
        const errors = [];

        sync.set(items).catch(error => errors.push(error.message));
        sync.set({ k0: 'changed', one_more: 1 }).catch(error => errors.push(error.message));
        sync.set({ k1: 'changed' }).catch(error => errors.push(error.message));
        await world.settle();

        expect(errors).toEqual(['MAX_ITEMS quota exceeded']);
        expect(Object.keys(world.storage.sync)).toHaveLength(512);
        expect(world.storage.sync.k0).toBe(0);
        expect(world.storage.sync.k1).toBe('changed');
    });

    test('Chrome: 120 writes a minute for each of set, remove and clear, from all contexts together', async () => {
        const world = createWorld();
        const one = world.openBlank('one').api.storage.sync;
        const two = world.openBlank('two').api.storage.sync;
        const errors = [];
        const note = error => errors.push(error.message);

        for (let i = 0; i < 60; i++) {
            one.set({ a: i }).catch(note);
            two.set({ b: i }).catch(note);
        }
        await world.settle();
        expect(errors).toEqual([]);

        two.set({ a: 'one too many' }).catch(note);
        await world.settle();
        expect(errors).toEqual(['This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.']);
        expect(world.storage.sync).toEqual({ a: 59, b: 59 });
        // remove and clear have limits of their own, and reads have none
        one.remove('a').catch(note);
        const read = one.get(null);
        await world.settle();
        expect(errors).toHaveLength(1);
        await expect(read).resolves.toEqual({ b: 59 });
        for (let i = 0; i < 121; i++) {
            one.clear().catch(note);
        }
        await world.settle();
        expect(errors).toEqual(['This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.', 'This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.']);

        // the minute is over
        await world.advance(60 * 1000 + 1);
        two.set({ a: 'again' }).catch(note);
        await world.settle();
        expect(errors).toHaveLength(2);
        expect(world.storage.sync).toEqual({ a: 'again' });
    });

    test('Chrome counts "<" and the line separators as its own JSON writer escapes them: six bytes each', async () => {
        const chrome = createWorld();
        const firefox = createWorld({ flavour: 'firefox' });
        const errors = [];
        // 1,400 characters, 8,400 bytes for Chrome
        const patterns = '<'.repeat(1400);
        expect(itemBytes('k', JSON.stringify(patterns))).toBe(1 + 2 + 1400 * 6);
        expect(itemBytes('k', JSON.stringify('\u2028'))).toBe(1 + 2 + 6);
        expect(itemBytes('k', JSON.stringify(patterns), 'firefox')).toBe(1 + 2 + 1400);

        chrome.openBlank().api.storage.sync.set({ k: patterns }).catch(error => errors.push('chrome: ' + error.message));
        firefox.openBlank().api.storage.sync.set({ k: patterns }).catch(error => errors.push('firefox: ' + error.message));
        await chrome.settle();
        await firefox.settle();

        expect(errors).toEqual(['chrome: QUOTA_BYTES_PER_ITEM quota exceeded']);
    });

    test('Chrome: 1,800 writes an hour', async () => {
        const world = createWorld();
        const { sync } = world.openBlank().api.storage;
        const errors = [];

        // 120 a minute for 15 minutes
        for (let minute = 0; minute < 15; minute++) {
            for (let i = 0; i < 120; i++) {
                sync.set({ a: minute * 120 + i }).catch(error => errors.push(error.message));
            }
            await world.advance(60 * 1000 + 1);
        }
        expect(errors).toEqual([]);

        sync.set({ a: 'over' }).catch(error => errors.push(error.message));
        await world.settle();
        expect(errors).toEqual(['This request exceeds the MAX_WRITE_OPERATIONS_PER_HOUR quota.']);

        await world.advance(45 * 60 * 1000);
        sync.set({ a: 'next hour' }).catch(error => errors.push(error.message));
        await world.settle();
        expect(errors).toHaveLength(1);
        expect(world.storage.sync.a).toBe('next hour');
    });

    test('Firefox: the same sizes, no write limit, its own error text', async () => {
        const world = createWorld({ flavour: 'firefox' });
        const { sync } = world.openBlank().api.storage;
        const errors = [];

        for (let i = 0; i < 200; i++) {
            sync.set({ a: i }).catch(error => errors.push(error.message));
        }
        sync.set({ big: 'x'.repeat(8192) }).catch(error => errors.push(error.message));
        await world.settle();

        expect(errors).toEqual(['QuotaExceededError: storage.sync API call exceeded its quota limitations.']);
        expect(world.storage.sync).toEqual({ a: 199 });
    });
});

describe('the limit of storage.local', () => {
    test('Chrome: 10,485,760 bytes; Firefox: none here', async () => {
        const chrome = createWorld();
        const firefox = createWorld({ flavour: 'firefox' });
        const errors = [];
        const big = valueOfBytes('big', LOCAL_LIMITS.QUOTA_BYTES);

        chrome.openBlank().api.storage.local.set({ big }).catch(error => errors.push(error.message));
        await chrome.settle();
        expect(errors).toEqual([]);
        chrome.contexts[0].api.storage.local.set({ more: 1 }).catch(error => errors.push(error.message));
        firefox.openBlank().api.storage.local.set({ big, more: 1 }).catch(error => errors.push(error.message));
        await chrome.settle();
        await firefox.settle();

        expect(errors).toEqual(['QUOTA_BYTES quota exceeded']);
        expect(chrome.storage.bytesInUse('local')).toBe(LOCAL_LIMITS.QUOTA_BYTES);
        expect(firefox.storage.bytesInUse('local')).toBeGreaterThan(LOCAL_LIMITS.QUOTA_BYTES);
    });
});

describe('runtime.lastError', () => {
    test('is set only while the callback of the failed call runs, in that context only', async () => {
        const world = createWorld();
        const page = world.openBlank('page');
        const other = world.openBlank('other');
        const seen = {};

        page.api.storage.sync.set({ big: 'x'.repeat(9000) }, () => {
            seen.inside = page.api.runtime.lastError;
            seen.otherContext = other.api.runtime.lastError;
        });
        seen.before = page.api.runtime.lastError;
        await world.settle();
        seen.after = page.api.runtime.lastError;

        expect(seen).toEqual({ before: undefined, inside: { message: 'QUOTA_BYTES_PER_ITEM quota exceeded' }, otherContext: undefined, after: undefined });
        expect(world.uncheckedLastErrors).toEqual([]);
    });

    test('is gone after a callback that throws, and a callback that never looks is noted', async () => {
        const world = createWorld();
        const page = world.openBlank();

        page.api.storage.sync.set({ big: 'x'.repeat(9000) }, () => {
            throw new Error('callback failed');
        });
        await world.settle();

        expect(page.api.runtime.lastError).toBeUndefined();
        world.claimErrors('callback failed', { kind: 'uncaught' });
        // Chrome logs "Unchecked runtime.lastError" for these
        expect(world.uncheckedLastErrors).toEqual([{ context: 'blank', message: 'QUOTA_BYTES_PER_ITEM quota exceeded' }]);
    });

    test('the promise form rejects and sets nothing', async () => {
        const world = createWorld();
        const page = world.openBlank();
        let seen = 'not rejected';

        page.api.storage.sync.set({ big: 'x'.repeat(9000) }).catch(error => {
            seen = [error instanceof page.window.Error, error.message, page.api.runtime.lastError];
        });
        await world.settle();

        expect(seen).toEqual([true, 'QUOTA_BYTES_PER_ITEM quota exceeded', undefined]);
    });
});

describe('storage.onChanged', () => {
    test('fires for set, remove and clear, in both areas, in every context including the writer\'s', async () => {
        const world = createWorld({ sync: { old: 1 }, local: { kept: true } });
        const writer = world.openBlank('writer');
        const reader = world.openBlank('reader');
        const events = [];
        listen(writer, events);
        listen(reader, events);

        writer.api.storage.sync.set({ old: 2, fresh: 'new' });
        writer.api.storage.sync.remove(['old', 'never there']);
        writer.api.storage.local.set({ kept: true, added: [1] });
        writer.api.storage.local.clear();
        await world.settle();

        const expected = [
            ['sync', { old: { oldValue: 1, newValue: 2 }, fresh: { newValue: 'new' } }],
            ['sync', { old: { oldValue: 2 } }],
            // only what changed: `kept` was set to the value it had
            ['local', { added: { newValue: [1] } }],
            ['local', { kept: { oldValue: true }, added: { oldValue: [1] } }],
        ];
        for (const context of ['writer', 'reader']) {
            expect(events.filter(event => event.to === context).map(event => [event.areaName, event.changes])).toEqual(expected);
        }
        expect('oldValue' in events[0].changes.fresh).toBe(false);
    });

    test('does not fire when nothing changed', async () => {
        const world = createWorld({ sync: { a: { deep: [1] } } });
        const page = world.openBlank();
        const events = listen(page);

        page.api.storage.sync.set({ a: { deep: [1] } });
        page.api.storage.sync.remove('missing');
        // the same value with its properties in another order is the same value
        page.api.storage.local.set({ b: { x: 1, y: [1, 2] } });
        await world.settle();
        events.length = 0;
        page.api.storage.local.set({ b: { y: [1, 2], x: 1 } });
        await world.settle();
        expect(events).toEqual([]);
        // an array in another order is not
        page.api.storage.local.set({ b: { y: [2, 1], x: 1 } });
        await world.settle();
        expect(events).toHaveLength(1);
        events.length = 0;
        page.api.storage.local.remove('b');
        await world.settle();
        events.length = 0;
        page.api.storage.local.clear();
        await world.settle();

        expect(events).toEqual([]);
    });

    test('Firefox reports every key of a set(), changed or not', async () => {
        const world = createWorld({ flavour: 'firefox', sync: { a: 1 } });
        const page = world.openBlank();
        const events = listen(page);

        page.api.storage.sync.set({ a: 1 });
        await world.settle();

        expect(events.map(event => event.changes)).toEqual([{ a: { oldValue: 1, newValue: 1 } }]);
    });

    test('an area\'s own onChanged gets that area\'s changes; a removed listener gets none', async () => {
        const world = createWorld();
        const page = world.openBlank();
        const sync = [];
        const removed = jest.fn();
        page.api.storage.sync.onChanged.addListener(changes => sync.push(changes));
        page.api.storage.onChanged.addListener(removed);
        page.api.storage.onChanged.removeListener(removed);

        page.api.storage.local.set({ a: 1 });
        page.api.storage.sync.set({ b: 2 });
        await world.settle();

        expect(sync).toEqual([{ b: { newValue: 2 } }]);
        expect(removed).not.toHaveBeenCalled();
    });

    test('one event per key can be asked for, while the operation stays one', async () => {
        const world = createWorld({ sync: { a: 1, b: 2, c: 3 }, eventsPerKey: true });
        const page = world.openBlank();
        const seen = [];
        // what sync storage holds when each event arrives
        page.api.storage.onChanged.addListener(changes => seen.push([Object.keys(changes), Object.keys(world.storage.sync)]));

        page.api.storage.sync.remove(['a', 'b', 'c']);
        await world.settle();

        expect(seen).toEqual([[['a'], []], [['b'], []], [['c'], []]]);
        expect(world.storage.ops({ method: 'remove' })).toHaveLength(1);
    });
});

describe('controlling single operations', () => {
    test('hold an operation and release it later', async () => {
        const world = createWorld();
        const page = world.openBlank('page');
        const done = jest.fn();

        const gate = world.storage.hold({ context: 'page', area: 'sync', method: 'set', key: 'a' });
        page.api.storage.sync.set({ other: 1 });
        page.api.storage.sync.set({ a: 1 }, done);
        await world.settle();
        expect(world.storage.sync).toEqual({ other: 1 });
        expect(gate.held.map(op => op.items)).toEqual([{ a: 1 }]);
        expect(done).not.toHaveBeenCalled();

        gate.release();
        await world.settle();
        expect(world.storage.sync).toEqual({ other: 1, a: 1 });
        expect(done).toHaveBeenCalledTimes(1);
    });

    test('release two writes in the other order', async () => {
        const world = createWorld();
        const one = world.openBlank('one');
        const two = world.openBlank('two');

        const first = world.storage.hold({ context: 'one', method: 'set' });
        const second = world.storage.hold({ context: 'two', method: 'set' });
        one.api.storage.sync.set({ winner: 'one' });
        two.api.storage.sync.set({ winner: 'two' });
        await world.settle();

        second.release();
        first.release();
        await world.settle();

        // the write made first was applied last
        expect(world.storage.sync.winner).toBe('one');
        expect(world.storage.ops({ method: 'set' }).map(op => op.context)).toEqual(['one', 'two']);
    });

    test('a read answered late: the caller gets a snapshot older than a write it already heard of', async () => {
        const world = createWorld({ sync: { a: 'old' } });
        const reader = world.openBlank('reader');
        const writer = world.openBlank('writer');
        const log = [];
        reader.api.storage.onChanged.addListener(changes => log.push('event: ' + changes.a.newValue));

        // the snapshot is taken, its answer is on the way ...
        const answer = world.storage.hold({ stage: 'answer', context: 'reader', method: 'get' });
        reader.api.storage.sync.get('a', items => log.push('read: ' + items.a));
        await world.settle();
        // ... when another context writes
        writer.api.storage.sync.set({ a: 'new' });
        await world.settle();
        answer.release();
        await world.settle();

        expect(log).toEqual(['event: new', 'read: old']);
    });

    test('drop: the operation is lost before the browser carries it out', async () => {
        const world = createWorld();
        const page = world.openBlank('page');
        const done = jest.fn();

        world.storage.drop({ context: 'page', method: 'set' });
        page.api.storage.local.set({ a: 1 }, done);
        await world.settle();
        await world.advance(60 * 1000);

        expect(world.storage.local).toEqual({});
        expect(done).not.toHaveBeenCalled();
        expect(world.storage.ops()[0]).toMatchObject({ applied: false, answered: false });
    });

    test('drop at the answer stage: carried out, but the caller never hears', async () => {
        const world = createWorld();
        const page = world.openBlank('page');
        const done = jest.fn();
        const events = listen(page);

        world.storage.drop({ stage: 'answer', context: 'page', method: 'set' });
        page.api.storage.local.set({ a: 1 }, done);
        await world.settle();

        expect(world.storage.local).toEqual({ a: 1 });
        expect(events).toHaveLength(1);
        expect(done).not.toHaveBeenCalled();
        expect(world.storage.ops()[0]).toMatchObject({ applied: true, answered: false });
    });

    test('fail a read: runtime.lastError and undefined items, or a rejection', async () => {
        const world = createWorld({ sync: { a: 1 } });
        const page = world.openBlank('page');
        const seen = [];

        world.storage.fail({ context: 'page', area: 'sync', method: 'get', times: 2 }, 'Sync is unavailable');
        page.api.storage.sync.get('a', items => seen.push([items, page.api.runtime.lastError.message]));
        page.api.storage.sync.get('a').catch(error => seen.push(error.message));
        page.api.storage.sync.get('a', items => seen.push(items));
        await world.settle();

        expect(seen).toEqual([[undefined, 'Sync is unavailable'], 'Sync is unavailable', { a: 1 }]);
    });

    test('nth picks a later occurrence', async () => {
        const world = createWorld();
        const page = world.openBlank('page');
        const errors = [];

        world.storage.fail({ context: 'page', method: 'set', nth: 2 });
        for (const value of [1, 2, 3]) {
            page.api.storage.local.set({ a: value }).catch(error => errors.push(value + ': ' + error.message));
        }
        await world.settle();

        expect(errors).toEqual(['2: Injected storage failure']);
        expect(world.storage.local.a).toBe(3);
    });

    test('a change event can reach one context late, or never', async () => {
        const world = createWorld();
        const writer = world.openBlank('writer');
        const late = world.openBlank('late');
        const deaf = world.openBlank('deaf');
        const events = [];
        for (const context of [writer, late, deaf]) {
            listen(context, events);
        }

        const event = world.storage.hold({ stage: 'event', to: 'late', key: 'a' });
        world.storage.drop({ stage: 'event', to: 'deaf', key: 'a' });
        writer.api.storage.sync.set({ a: 1 });
        await world.settle();
        expect(events.map(entry => entry.to)).toEqual(['writer']);

        event.release();
        await world.settle();
        expect(events.map(entry => entry.to)).toEqual(['writer', 'late']);
    });

    test.each([
        ['events-first', ['event', 'answer']],
        ['answer-first', ['answer', 'event']],
    ])('%s: the writer gets its change event and its answer in that order', async (order, expected) => {
        const world = createWorld({ order });
        const page = world.openBlank();
        const log = [];
        page.api.storage.onChanged.addListener(() => log.push('event'));

        page.api.storage.sync.set({ a: 1 }, () => log.push('answer'));
        await world.settle();

        expect(log).toEqual(expected);
    });

    test('a change from another device: sync changes and every context hears, nobody is answered', async () => {
        const world = createWorld({ sync: { a: 1, b: 2 } });
        const events = listen(world.openBlank('one'));
        listen(world.openBlank('two'), events);

        world.storage.remoteChange({ set: { a: 10, c: 3 }, remove: ['b'] });
        expect(events).toEqual([]);
        await world.settle();

        expect(world.storage.sync).toEqual({ a: 10, c: 3 });
        const changes = { a: { oldValue: 1, newValue: 10 }, c: { newValue: 3 }, b: { oldValue: 2 } };
        expect(events).toEqual([{ to: 'one', areaName: 'sync', changes }, { to: 'two', areaName: 'sync', changes }]);
        expect(world.storage.ops()[0]).toMatchObject({ context: '(another device)', method: 'remote', changed: ['a', 'c', 'b'] });
    });

    test('a rule that never matched, and an operation left held, fail the test', async () => {
        const world = createWorld();
        const page = world.openBlank('page');

        world.storage.fail({ context: 'pgae', method: 'set' });
        const gate = world.storage.hold({ context: 'page', method: 'get' });
        page.api.storage.local.get('a', () => {});
        await world.settle();

        expect(() => world.storage.hold({ contxt: 'page' })).toThrow('Unknown key in a storage rule: contxt');
        // closing the world is no way around the check after the test; a harness test says it expects the failure
        world.close();
        world.expectVerifyToFail(/storage rule never matched: fail \{"context":"pgae","method":"set"\}[\s\S]*still held at the end of the test: page local\.get\(a\)/);
        void gate;
    });

    test('two rules for the same calls each count every one of them', async () => {
        const world = createWorld();
        const page = world.openBlank('page');

        const first = world.storage.hold({ context: 'page', method: 'set', nth: 1 });
        const second = world.storage.hold({ context: 'page', method: 'set', nth: 2 });
        for (const value of [1, 2, 3]) {
            page.api.storage.local.set({ ['write' + value]: value });
        }
        await world.settle();

        expect(first.held.map(op => op.keys)).toEqual([['write1']]);
        expect(second.held.map(op => op.keys)).toEqual([['write2']]);
        expect(world.storage.local).toEqual({ write3: 3 });
        first.release();
        second.release();
        await world.settle();
    });

    test('key: null matches a whole-area call at every stage, the events of clear() too', async () => {
        const world = createWorld({ local: { a: 1, b: 2 } });
        const writer = world.openBlank('writer');
        const reader = world.openBlank('reader');
        const events = listen(reader);

        const event = world.storage.hold({ stage: 'event', method: 'clear', key: null, to: 'reader' });
        writer.api.storage.local.clear();
        await world.settle();
        expect(world.storage.local).toEqual({});
        expect(events).toEqual([]);

        event.release();
        await world.settle();
        expect(events.map(entry => Object.keys(entry.changes))).toEqual([['a', 'b']]);
    });

    test('a closed context reaches the storage no more', async () => {
        const world = createWorld();
        const page = world.openBlank('page');
        page.close();

        page.api.storage.local.set({ fromTheDead: true });
        await world.settle();

        expect(world.storage.local).toEqual({});
        expect(world.storage.ops()).toEqual([]);
    });

    test('every call is logged with what became of it', async () => {
        const world = createWorld();
        const page = world.openBlank('page');

        page.api.storage.sync.set({ a: 1, b: 2 });
        page.api.storage.sync.set({ big: 'x'.repeat(9000) }).catch(() => {});
        page.api.storage.sync.get(null, () => {});
        await world.advance(5);

        expect(world.storage.ops().map(({ context, area, method, keys, form, applied, answered, error, changed }) =>
            ({ context, area, method, keys, form, applied, answered, error, changed }))).toEqual([
            { context: 'page', area: 'sync', method: 'set', keys: ['a', 'b'], form: 'promise', applied: true, answered: true, error: null, changed: ['a', 'b'] },
            { context: 'page', area: 'sync', method: 'set', keys: ['big'], form: 'promise', applied: false, answered: true, error: 'QUOTA_BYTES_PER_ITEM quota exceeded', changed: [] },
            { context: 'page', area: 'sync', method: 'get', keys: null, form: 'callback', applied: true, answered: true, error: null, changed: [] },
        ]);
        expect(world.storage.ops({ method: 'set', key: 'a' })).toHaveLength(1);
        expect(world.storage.ops({ key: null })).toHaveLength(1);
    });
});
