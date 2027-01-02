/**
 * Runs after every harness test: each world the test made, closed or not, is settled, checked (no
 * unclaimed error in a context, no storage rule that never matched, no operation left held, no page
 * that wrote the watch history to storage.sync itself) and closed.
 */

const { checkWorlds, worldsToCheck } = require('./lib/world');

// Time is virtual here, so a test is slow only for what it computes: under coverage on a CI machine that
// can take longer than Jest's 5 s
jest.setTimeout(30000);

const WRITES = ['set', 'remove', 'clear'];

// Only the background writes the history's keys. Not checked on another checkout (YBS_SOURCE_ROOT),
// nor for the bare pages a test makes calls from (world.openBlank()).
function historyWritesOfPages(world) {
    return world.storage.ops({ area: 'sync', where: op => WRITES.includes(op.method) })
        .filter(op => op.context !== 'background' && !world.blankPages.has(op.context))
        .filter(op => op.keys === null || op.keys.some(key => key.startsWith('vw_')))
        .map(op => op.context + ' wrote the watch history to storage.sync itself: ' + op.method + ' ' + op.keys);
}

afterEach(async () => {
    const worlds = worldsToCheck();
    const problems = await checkWorlds({ close: true });
    if (!process.env.YBS_SOURCE_ROOT) {
        problems.push(...worlds.flatMap(historyWritesOfPages));
    }
    if (problems.length > 0) {
        throw new Error(problems.join('\n'));
    }
});
