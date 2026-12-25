/**
 * Runs after every harness test: each world the test made, closed or not, is settled, checked (no
 * unclaimed error in a context, no storage rule that never matched, no operation left held) and
 * closed.
 */

const { checkWorlds } = require('./lib/world');

afterEach(async () => {
    const problems = await checkWorlds({ close: true });
    if (problems.length > 0) {
        throw new Error(problems.join('\n'));
    }
});
