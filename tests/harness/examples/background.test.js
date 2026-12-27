/**
 * The background's life: the browser stops it when it likes, and starts it again for an event it had a
 * listener for. Alarms outlive it.
 */

const { createWorld, DEFAULT_NOW, NO_RECEIVER } = require('..');

const MINUTE = 60 * 1000;
const running = world => world.contexts.some(context => context.kind === 'background');

describe('stopping and starting the background', () => {
    test('createWorld({background: true}) starts it; stopping drops what it was doing', async () => {
        const world = createWorld({ background: true });
        expect(running(world)).toBe(true);
        const background = world.contexts[0];
        const late = jest.fn();
        background.global.setTimeout(late, 10);
        background.api.storage.local.get(null, late);

        world.stopBackground();
        await world.advance(1000);

        expect(late).not.toHaveBeenCalled();
        expect(running(world)).toBe(false);
        expect(() => world.stopBackground()).toThrow(/not running/);
    });

    test.each(['chrome', 'firefox'])('a storage change starts it again, and it gets the event (%s)', async flavour => {
        const world = createWorld({ flavour, background: true });
        const page = world.openBlank('page');
        await world.advance(1000);
        world.stopBackground();
        const reads = () => world.storage.ops({ context: 'background', method: 'get' }).length;
        const before = reads();

        page.api.storage.local.set({ vw_dirty: 'x' });
        await world.advance(1000);

        expect(running(world)).toBe(true);
        expect(reads()).toBeGreaterThan(before);
    });

    test('so does a message; one to a background that was closed for good finds nobody', async () => {
        const world = createWorld({ background: true });
        const page = world.openBlank('page');
        world.stopBackground();
        const answers = [];
        const ask = () => page.api.runtime.sendMessage({ action: 'getUiCatalogs', language: 'xx' }).then(answer => answers.push(answer), error => answers.push(error.message));

        ask();
        await world.settle();
        expect(answers).toEqual([null]);
        expect(running(world)).toBe(true);

        world.contexts.find(context => context.kind === 'background').close();
        ask();
        await world.settle();
        expect(answers).toEqual([null, NO_RECEIVER]);
    });

    test('runtime.onStartup and onInstalled are fired by the test', async () => {
        const world = createWorld();
        const background = world.startBackground();
        const heard = [];
        background.api.runtime.onStartup.addListener(() => heard.push('startup'));
        background.api.runtime.onInstalled.addListener(details => heard.push(details.reason));

        background.startup();
        background.install({ reason: 'update' });
        await world.settle();

        expect(heard).toEqual(['startup', 'update']);
    });
});

describe('alarms', () => {
    test('ring on the virtual clock, once or periodically, until cleared', async () => {
        const world = createWorld();
        const page = world.openBlank('page');
        const rung = [];
        page.api.alarms.onAlarm.addListener(alarm => rung.push(alarm.name + ' @' + (world.now() - DEFAULT_NOW) / MINUTE));
        page.api.alarms.create('once', { delayInMinutes: 2 });
        page.api.alarms.create('often', { periodInMinutes: 1 });
        await world.settle();

        await world.advance(3 * MINUTE);
        expect(rung).toEqual(['often @1', 'once @2', 'often @2', 'often @3']);

        const seen = {};
        page.api.alarms.get('often').then(alarm => { seen.often = alarm; });
        page.api.alarms.get('once').then(alarm => { seen.once = alarm; });
        page.api.alarms.clear('often').then(existed => { seen.cleared = existed; });
        await world.settle();
        expect(seen).toEqual({ often: { name: 'often', scheduledTime: DEFAULT_NOW + 4 * MINUTE, periodInMinutes: 1 }, once: undefined, cleared: true });

        await world.advance(5 * MINUTE);
        expect(rung).toHaveLength(4);
        expect(world.alarms).toEqual([]);
    });

    test('an alarm starts a stopped background', async () => {
        const world = createWorld({ background: true });
        const page = world.openBlank('page');
        await world.advance(1000);
        page.api.alarms.create('test', { delayInMinutes: 1 });
        await world.settle();
        world.stopBackground();

        await world.advance(MINUTE - 1);
        expect(running(world)).toBe(false);
        await world.advance(1);
        expect(running(world)).toBe(true);
    });

    test('exist only with the manifest\'s permission, and never for content scripts', async () => {
        const manifest = JSON.parse(JSON.stringify(createWorld().manifest));
        const tab = await createWorld().openTab('https://music.youtube.com/');
        expect(tab.api.alarms).toBeUndefined();

        manifest.permissions = ['storage'];
        expect(createWorld({ manifest }).openBlank('page').api.alarms).toBeUndefined();
    });
});
