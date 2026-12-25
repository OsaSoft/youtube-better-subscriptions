/**
 * A test for a bug that is still in the shipped code. It passes while the bug is there and fails
 * once it is fixed ("no longer reproduces"), so the fix is noticed and the test becomes a plain
 * regression test.
 *
 * Unlike Jest's test.failing, which passes on any error, only the final expectation may fail, and
 * only with a Jest assertion error: an exception in the scenario, an error in one of the extension's
 * contexts that the scenario didn't claim, or a storage rule that never matched fails the test.
 *
 *   knownBug('audit (i)', 'two tabs marking at the same moment both reach sync',
 *       async () => { ...; return { world, ... }; },    // scenario: must work, checks its own steps
 *       ({ world }) => { expect(...).toEqual(...); });  // what the shipped code should do
 *
 * YBS_KNOWN_BUGS=show runs them as ordinary tests, so each prints its expected and received values.
 */

const { checkWorlds } = require('./world');

const SHOW = process.env.YBS_KNOWN_BUGS === 'show';

function isAssertionError(error) {
    // what expect() throws: Jest's own error class, with the matcher's result
    return Boolean(error && error.matcherResult !== undefined && error.constructor && error.constructor.name === 'JestAssertionError');
}

function knownBug(reference, name, scenario, expectation) {
    if (typeof scenario !== 'function' || typeof expectation !== 'function') {
        throw new TypeError('knownBug(reference, name, scenario, expectation)');
    }
    test(name + ' [known bug: ' + reference + ']', async () => {
        const state = await scenario();
        // the scenario itself must be clean: what it leaves is not what the expectation is about
        const problems = await checkWorlds({ close: false });
        if (problems.length > 0) {
            throw new Error(problems.join('\n'));
        }
        if (SHOW) {
            await expectation(state);
            return;
        }
        let failure = null;
        try {
            await expectation(state);
        } catch (error) {
            failure = error;
        }
        if (failure === null) {
            throw new Error('Known bug ' + reference + ' no longer reproduces. If it was fixed, turn this knownBug() into a plain test().');
        }
        if (!isAssertionError(failure)) {
            throw failure;
        }
    });
}

module.exports = { knownBug };
