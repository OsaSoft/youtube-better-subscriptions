/**
 * Nothing that goes wrong in one of the extension's contexts is swallowed: every error is recorded
 * with its context, and a test that doesn't claim it fails.
 */

const { createWorld, knownBug } = require('..');

function worldWithPage() {
    const world = createWorld();
    return { world, page: world.openBlank('page') };
}

describe('errors of a context are recorded', () => {
    test('an exception in a timer', async () => {
        const { world, page } = worldWithPage();
        page.eval('setTimeout(() => { throw new RangeError("in a timer"); }, 10)');

        await world.advance(10);

        const [entry] = world.claimErrors('in a timer');
        expect(entry).toMatchObject({ context: 'page', kind: 'uncaught', where: 'timer', text: 'RangeError: in a timer' });
        expect(entry.error).toBeInstanceOf(page.window.RangeError);
    });

    test('an exception in an event listener or an observer', async () => {
        const { world, page } = worldWithPage();
        page.eval(`
            document.addEventListener("click", () => { throw new Error("in a listener"); });
            new MutationObserver(() => { throw new Error("in an observer"); }).observe(document.body, { childList: true });
        `);

        page.click(page.document.body);
        page.document.body.append('text');
        await world.settle();

        expect(world.claimErrors('in a listener')[0]).toMatchObject({ kind: 'uncaught', where: 'event listener' });
        expect(world.claimErrors('in an observer')[0]).toMatchObject({ kind: 'uncaught', where: 'event listener' });
    });

    test('an exception in a storage callback, a change listener and a message listener', async () => {
        const { world, page } = worldWithPage();
        const other = world.openBlank('other');
        page.eval(`
            chrome.storage.onChanged.addListener(() => { throw new Error("in onChanged"); });
            chrome.runtime.onMessage.addListener(() => { throw new Error("in onMessage"); });
            chrome.storage.local.set({ a: 1 }, () => { throw new Error("in a storage callback"); });
        `);
        other.api.runtime.sendMessage({ hello: 1 }, () => {
            void other.api.runtime.lastError;
            throw new Error('in a response callback');
        });

        await world.settle();

        expect(world.claimErrors('in a response callback')[0]).toMatchObject({ context: 'other', where: 'callback of an extension API call' });

        expect(world.claimErrors('in a storage callback')[0].where).toBe('callback of an extension API call');
        expect(world.claimErrors('in onChanged')[0].where).toBe('storage.onChanged listener');
        expect(world.claimErrors('in onMessage')[0].where).toBe('runtime.onMessage listener');
        expect(world.errors).toEqual([]);
    });

    test('an unhandled promise rejection', async () => {
        const { world, page } = worldWithPage();
        page.eval('(async () => { await chrome.storage.local.get(null); notDefinedAnywhere(); })()');

        await world.settle();

        const [entry] = world.claimErrors(/notDefinedAnywhere is not defined/, { kind: 'rejection' });
        expect(entry).toMatchObject({ context: 'page', where: 'unhandled promise rejection' });
    });

    test('a rejection that is handled is not an error', async () => {
        const { world, page } = worldWithPage();
        page.eval('Promise.reject(new Error("handled")).catch(() => {})');

        await world.settle();

        expect(world.errors).toEqual([]);
    });

    test('console.error, as the extension\'s logError() writes it; log and warn are kept apart', async () => {
        const world = createWorld();
        const tab = await world.openTab('https://www.youtube.com/feed/subscriptions');
        // an empty page: the extension finds nowhere to put its controls and says so
        await world.settle();

        const claimed = world.claimErrors(/Could not find UI insertion point|addElementToMenuUI/, { context: 'tab1', kind: 'console.error' });
        expect(claimed.length).toBeGreaterThan(0);
        tab.eval('console.log("a", {b: 1}); console.warn("careful")');
        expect(tab.console.log).toContain('a {"b":1}');
        expect(tab.console.warn).toEqual(['careful']);
    });

    test('an exception while a script loads', async () => {
        const world = createWorld({ manifest: { manifest_version: 3, content_scripts: [{ matches: ['*://*.youtube.com/*'], js: ['settingsLoader.js'] }] } });

        await world.openTab('https://www.youtube.com/');

        expect(world.claimErrors(/is not defined/)[0]).toMatchObject({ kind: 'uncaught', where: 'loading settingsLoader.js' });
    });
});

describe('an error nobody claims fails the test', () => {
    test('world.verify() throws, naming the context and the error', async () => {
        const { world, page } = worldWithPage();
        page.eval('setTimeout(() => { throw new Error("nobody expects this"); }, 0)');
        await world.advance(0);

        expect(() => world.verify()).toThrow(/did not claim[\s\S]*\[page\] uncaught \(timer\): Error: nobody expects this/);

        // claiming something else doesn't help, and says what is there
        expect(() => world.claimErrors('another error')).toThrow(/No context error matches another error[\s\S]*nobody expects this/);
        world.claimErrors('nobody expects this');
        expect(() => world.verify()).not.toThrow();
    });
});

describe('there is no way around the check after a test', () => {
    // what setup.js runs after every test
    const { checkWorlds } = require('../lib/world');

    test('closing the world does not excuse its errors', async () => {
        const { world, page } = worldWithPage();
        page.eval('console.error("left behind")');
        world.close();

        const problems = await checkWorlds({ close: false });

        expect(problems.join('\n')).toMatch(/\[page\] console\.error \(console\.error\): left behind/);
        world.expectVerifyToFail(/left behind/);
    });

    test('a callback that was ready to run, and throws, is still seen', async () => {
        const { world, page } = worldWithPage();
        // the test ends without settling
        page.eval('chrome.storage.local.get(null, () => { throw new Error("thrown after the test body"); })');

        const problems = await checkWorlds({ close: false });

        expect(problems.join('\n')).toMatch(/thrown after the test body/);
        world.expectVerifyToFail(/thrown after the test body/);
    });

    test('a tab whose loading the test did not await is still checked, once it has loaded', async () => {
        const world = createWorld();
        // an empty feed: the extension logs an error when its scripts have run and storage has answered
        world.openTab('https://www.youtube.com/feed/subscriptions');

        const problems = await checkWorlds({ close: false });

        expect(problems.join('\n')).toMatch(/Could not find UI insertion point/);
        world.expectVerifyToFail(/Could not find UI insertion point/);
    });

    test('accepting an expected failure does not excuse what happens afterwards', async () => {
        const { world, page } = worldWithPage();
        page.eval('console.error("expected")');
        world.expectVerifyToFail(/expected/);

        page.eval('chrome.storage.local.get(null, () => console.error("not expected"))');
        const problems = await checkWorlds({ close: false });

        expect(problems.join('\n')).toMatch(/not expected/);
        expect(problems.join('\n')).not.toMatch(/\): expected/);
        world.expectVerifyToFail(/not expected/);
    });

    test('a page that is closed does nothing more: no errors, no timers, no storage, no tabs', async () => {
        const world = createWorld();
        const page = world.openBlank('page');
        // what a page's observer may do when jsdom empties the closing document
        page.eval(`new MutationObserver(() => {
            console.error("while closing");
            chrome.tabs.create({ url: "after-close.html" });
            chrome.storage.local.set({ afterClose: true });
            setInterval(() => {}, 1000);
        }).observe(document.documentElement, { childList: true, subtree: true });`);

        page.close();
        await world.advance(5000);

        expect(world.errors).toEqual([]);
        expect(world.createdTabs).toEqual([]);
        expect(world.storage.local).toEqual({});
        expect(world.clock.pendingTimers()).toEqual([]);
    });
});

describe('knownBug', () => {
    // run through a stand-in for test(), to see what a knownBug() test does
    async function outcome(scenario, expectation) {
        const realTest = global.test;
        let body;
        global.test = (name, fn) => { body = fn; };
        try {
            knownBug('example', 'example', scenario, expectation);
        } finally {
            global.test = realTest;
        }
        try {
            await body();
            return 'passes';
        } catch (error) {
            return 'fails: ' + error.message.split('\n')[0];
        }
    }
    const showing = process.env.YBS_KNOWN_BUGS === 'show';

    (showing ? test.skip : test)('passes only while the final expectation fails on an assertion', async () => {
        expect(await outcome(() => 1, value => expect(value).toBe(2))).toBe('passes');
        expect(await outcome(() => 1, value => expect(value).toBe(1)))
            .toBe('fails: Known bug example no longer reproduces. If it was fixed, turn this knownBug() into a plain test().');
        // not an assertion: the expectation itself is broken
        expect(await outcome(() => 1, value => value.missing.property)).toMatch(/^fails: Cannot read properties of undefined/);
        // nor is an error that merely looks like one
        expect(await outcome(() => 1, () => { throw Object.assign(new Error('not an assertion'), { matcherResult: {} }); })).toBe('fails: not an assertion');
        // the scenario must work
        expect(await outcome(() => { throw new Error('scenario broke'); }, () => expect(1).toBe(2))).toBe('fails: scenario broke');
        expect(await outcome(() => expect('step').toBe('done'), () => expect(1).toBe(2))).toMatch(/^fails: expect\(received\)\.toBe/);
    });

    (showing ? test.skip : test)('fails when the scenario leaves an error in a context unclaimed', async () => {
        const result = await outcome(async () => {
            const { world, page } = worldWithPage();
            page.eval('setTimeout(() => { throw new Error("unrelated crash"); }, 0)');
            await world.advance(0);
            return world;
        }, () => expect(1).toBe(2));

        expect(result).toMatch(/^fails: Errors in the extension's contexts that the test did not claim/);
        for (const world of require('../lib/world').worldsToCheck()) {
            world.takeErrors('unrelated crash');
        }
    });
});
