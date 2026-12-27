/**
 * The virtual clock: one time for every context, moved only by world.advance().
 */

const realTimers = require('timers');
const { createWorld, DEFAULT_NOW } = require('..');

const FEED_URL = 'https://www.youtube.com/feed/subscriptions';
const FEED = 'subscription-feed-2026.html';
const PREFIX = 'osasoft-better-subscriptions_';

describe('one clock for every context', () => {
    test('Date, performance.now and the world agree, and only advance() moves them', async () => {
        const world = createWorld();
        const page = world.openBlank('page');
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        const background = world.startBackground();
        const times = () => [page.eval('Date.now()'), tab.eval('new Date().getTime()'), background.eval('Date.now()'), world.now()];

        expect(times()).toEqual([DEFAULT_NOW, DEFAULT_NOW, DEFAULT_NOW, DEFAULT_NOW]);
        await world.settle();
        // real time passes; virtual time does not
        await new Promise(resolve => realTimers.setTimeout(resolve, 50));
        expect(times()).toEqual([DEFAULT_NOW, DEFAULT_NOW, DEFAULT_NOW, DEFAULT_NOW]);

        await world.advance(1500);

        expect(times()).toEqual(Array(4).fill(DEFAULT_NOW + 1500));
        expect(page.eval('performance.now()')).toBe(1500);
        // still the context's own Date
        expect(page.eval('new Date() instanceof Date && new Date(0).getTime() === 0 && Date.UTC(2026, 0, 1) === 1767225600000')).toBe(true);
        expect(page.eval('new Date().toISOString()')).toBe('2026-12-01T12:00:01.500Z');
        expect(page.eval('Date()')).toBe(new Date(DEFAULT_NOW + 1500).toString());
    });

    test('a world can start at another time', () => {
        const world = createWorld({ now: Date.UTC(2027, 0, 1) });

        expect(world.openBlank().eval('new Date().getFullYear()')).toBe(2027);
    });

    test('timers of all contexts run in time order; real waiting runs none', async () => {
        const world = createWorld();
        const one = world.openBlank('one');
        const two = world.openBlank('two');
        const log = [];
        one.window.setTimeout(() => log.push('one at 30'), 30);
        two.window.setTimeout(() => log.push('two at 10'), 10);
        one.window.setTimeout(() => log.push('one at 10, set later'), 10);
        two.window.setInterval(() => log.push('two every 20'), 20);
        const cancelled = one.window.setTimeout(() => log.push('cancelled'), 5);
        one.window.clearTimeout(cancelled);
        one.window.requestAnimationFrame(time => log.push('frame at ' + time));

        await new Promise(resolve => realTimers.setTimeout(resolve, 50));
        expect(log).toEqual([]);

        await world.advance(9);
        expect(log).toEqual([]);
        await world.advance(1);
        expect(log).toEqual(['two at 10', 'one at 10, set later']);
        await world.advance(30);
        expect(log).toEqual(['two at 10', 'one at 10, set later', 'frame at 16', 'two every 20', 'one at 30', 'two every 20']);
        expect(world.clock.pendingTimers()).toEqual([{ in: 20, owner: 'two', repeats: true }]);
    });

    test('between two timers everything that is ready runs: promises, storage answers, events', async () => {
        const world = createWorld();
        const one = world.openBlank('one');
        const two = world.openBlank('two');
        const log = [];
        const at = text => log.push(text + ' @' + (world.now() - DEFAULT_NOW));
        two.api.storage.onChanged.addListener(() => at('two hears the change'));
        one.window.setTimeout(() => {
            at('timer');
            Promise.resolve().then(() => at('promise'));
            one.api.storage.sync.set({ a: 1 }, () => {
                at('storage answer');
                one.window.setTimeout(() => at('timer set by the answer'), 0);
            });
        }, 100);
        two.window.setTimeout(() => at('next timer'), 101);

        await world.advance(200);

        expect(log).toEqual([
            'timer @100',
            'promise @100',
            'two hears the change @100',
            'storage answer @100',
            'timer set by the answer @100',
            'next timer @101',
        ]);
    });

    test('a context cancels only its own timers, and a callback\'s `this` is its window', async () => {
        const world = createWorld();
        const one = world.openBlank('one');
        const two = world.openBlank('two');
        const log = [];
        const id = one.window.setTimeout(function () { log.push(this === one.window ? 'one ran, this is its window' : 'wrong this'); }, 10);
        const frame = one.window.requestAnimationFrame(() => log.push('frame ran'));

        two.window.clearTimeout(id);
        one.window.clearTimeout(frame);
        await world.advance(20);

        expect(log).toEqual(['one ran, this is its window', 'frame ran']);
    });

    test('a timer that keeps setting itself with no delay is slowed to 4 ms, as in browsers', async () => {
        const world = createWorld();
        const page = world.openBlank();
        page.eval('var runs = 0; function again() { runs++; setTimeout(again, 0); } again();');

        // the call itself and five nested timers run at once; the sixth timer waits
        await world.advance(0);
        expect(page.window.runs).toBe(6);

        await world.advance(40);
        expect(page.window.runs).toBe(16);
        await expect(world.advance(Infinity)).rejects.toThrow(/finite/);

        // the same through a promise, and for an interval
        const other = world.openBlank('other');
        other.eval('var viaPromise = 0; function next() { viaPromise++; setTimeout(() => Promise.resolve().then(next), 0); } next();');
        other.eval('var ticks = 0; setInterval(() => { ticks++; }, 1);');
        await world.advance(0);
        expect(other.window.viaPromise).toBe(6);
        await world.advance(40);
        // five ticks a millisecond apart, then one every 4 ms
        expect(other.window.ticks).toBe(5 + Math.floor((40 - 5) / 4));
    });

    test('the background worker has the clock too, and its microtask errors are caught', async () => {
        const world = createWorld();
        const background = world.startBackground();

        await world.advance(250);
        expect(background.eval('performance.now()')).toBe(250);

        background.eval('queueMicrotask(() => { throw new Error("in a microtask"); })');
        await world.settle();
        expect(world.claimErrors('in a microtask')[0]).toMatchObject({ context: 'background', kind: 'uncaught', where: 'microtask' });
    });

    test('a closed context\'s timers and pending answers never run', async () => {
        const world = createWorld();
        const page = world.openBlank();
        const ran = jest.fn();
        page.window.setTimeout(ran, 10);
        page.window.setInterval(ran, 10);
        page.api.storage.local.get(null, ran);

        page.close();
        await world.advance(100);

        expect(ran).not.toHaveBeenCalled();
        expect(world.clock.pendingTimers()).toEqual([]);
    });

    test('settle() says so when the contexts never come to rest, and refuses to run twice at once', async () => {
        const world = createWorld();
        const page = world.openBlank();
        const again = () => page.api.storage.local.get(null, again);
        again();

        await expect(world.settle()).rejects.toThrow(/does not settle/);
        page.close();

        const first = world.settle();
        await expect(world.advance(1)).rejects.toThrow(/while another one is running/);
        await first;
    });
});

describe('the extension\'s own timing, to the millisecond', () => {
    test('the history writer\'s 250 ms: a video marked as a watch page loads is synced exactly that much later', async () => {
        const world = createWorld({ background: true });
        await world.advance(1000);
        await world.openTab('https://www.youtube.com/watch?v=testVid_009');
        await world.settle();
        expect(world.storage.local).toHaveProperty('wtestVid_009');
        const writes = () => world.storage.ops({ area: 'sync', method: 'set' }).length;

        await world.advance(249);
        expect(writes()).toBe(0);

        await world.advance(1);
        expect(writes()).toBe(1);
        expect(world.storage.sync.vw_0).toHaveLength(1);
        expect(world.storage.sync.vw_0[0]).toMatch(/^wtestVid_009:/);
    });

    test('the 3 s feed scan: a hidden card YouTube shows again is hidden by the next scan, not before', async () => {
        const world = createWorld({ local: { wtestVid_001: DEFAULT_NOW - 1000 } });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.settle();
        const item = tab.$('a[href*="testVid_001"]').closest('ytd-rich-item-renderer');
        const hidden = () => item.style.display === 'none';
        expect(hidden()).toBe(true);

        // a style change is not something the extension's observer watches
        item.style.display = '';
        item.classList.remove(PREFIX + 'hidden');
        await world.advance(2999);
        expect(hidden()).toBe(false);

        await world.advance(1);
        expect(hidden()).toBe(true);
    });

    test('the scan interval follows the setting', async () => {
        const settings = { 'settings.hide.watched.refresh.rate': 5000 };
        const world = createWorld({ local: { settings_cache: settings, wtestVid_001: DEFAULT_NOW - 1000 }, sync: { settings } });
        const tab = await world.openTab(FEED_URL, { fixture: FEED });
        await world.settle();
        const item = tab.$('a[href*="testVid_001"]').closest('ytd-rich-item-renderer');
        item.style.display = '';
        item.classList.remove(PREFIX + 'hidden');

        await world.advance(4999);
        expect(item.style.display).toBe('');
        await world.advance(1);
        expect(item.style.display).toBe('none');
    });
});
