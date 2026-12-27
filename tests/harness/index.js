/**
 * Page harness: loads the extension's pages the way a browser does. See README.md.
 */

const { createWorld, REPO_ROOT, DEFAULT_NOW } = require('./lib/world');
const { knownBug } = require('./lib/known-bug');
const { SYNC_LIMITS, LOCAL_LIMITS, itemBytes } = require('./lib/storage');
const { NO_RECEIVER, PORT_CLOSED, CHANNEL_CLOSED } = require('./lib/extension-api');

module.exports = { createWorld, knownBug, SYNC_LIMITS, LOCAL_LIMITS, itemBytes, NO_RECEIVER, PORT_CLOSED, CHANNEL_CLOSED, REPO_ROOT, DEFAULT_NOW };
