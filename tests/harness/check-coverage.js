#!/usr/bin/env node
/*
 * Run after `npm run test:coverage:harness`: checks that the page harness's tests alone measured
 * coverage for the code the extension loads. Every script named by manifest.json (content scripts,
 * background) and by the <script> tags of the extension's pages must be in
 * coverage/harness/coverage-summary.json with at least one line covered. A file at 0 % means the
 * harness no longer loads it, or coverage no longer attributes it (e.g. a script evaluated under a
 * name that isn't its file URL).
 *
 *   node tests/harness/check-coverage.js [coverage/harness/coverage-summary.json]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '../..');
const summaryFile = path.resolve(process.argv[2] || path.join(root, 'coverage/harness/coverage-summary.json'));

// The script elements of a page, as a browser finds them, resolved against the page
function scriptsOf(page) {
    const base = 'https://extension.invalid/';
    const { document } = new JSDOM(fs.readFileSync(path.join(root, page), 'utf8'), { url: base + page }).window;
    return [...document.querySelectorAll('script[src]')].map(script => decodeURIComponent(new URL(script.src).pathname.slice(1)));
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const pages = [manifest.options_ui && manifest.options_ui.page, manifest.action && manifest.action.default_popup, 'pages/changelog.html'].filter(Boolean);
const expected = new Set([
    ...(manifest.content_scripts || []).flatMap(entry => entry.js || []),
    ...(manifest.background && manifest.background.service_worker ? [manifest.background.service_worker] : []),
    ...((manifest.background && manifest.background.scripts) || []),
    ...pages.flatMap(scriptsOf),
]);

if (!fs.existsSync(summaryFile)) {
    console.error('No coverage summary at ' + summaryFile + ': run `npm run test:coverage:harness` first.');
    process.exit(1);
}
const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
const byFile = {};
for (const file of Object.keys(summary)) {
    if (file !== 'total') {
        byFile[path.relative(root, file).split(path.sep).join('/')] = summary[file];
    }
}

const missing = [...expected].filter(file => !byFile[file] || !(byFile[file].lines.covered > 0));
for (const file of [...expected].sort()) {
    const entry = byFile[file];
    console.log(file.padEnd(32) + (entry ? String(entry.lines.pct).padStart(6) + ' % lines' + String(entry.branches.pct).padStart(8) + ' % branches' : '  not measured'));
}
console.log('total'.padEnd(32) + String(summary.total.lines.pct).padStart(6) + ' % lines' + String(summary.total.branches.pct).padStart(8) + ' % branches');

if (missing.length > 0) {
    console.error('\nNo coverage measured for: ' + missing.join(', '));
    process.exit(1);
}
console.log('\nCoverage was measured for all ' + expected.size + ' scripts the manifest and the pages name.');
