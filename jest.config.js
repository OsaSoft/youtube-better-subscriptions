// Two projects: the unit and integration tests run in Jest's jsdom environment with the mocks of
// tests/setup.js; the page harness (tests/harness) makes its own documents, one per context.
module.exports = {
    verbose: true,
    // V8's own coverage: the shipped files run in vm contexts, which Babel instrumentation can't see
    // (tests/harness/README.md, "Coverage")
    coverageProvider: 'v8',
    collectCoverageFrom: [
        '*.js',
        'videos/*.js',
        'pages/**/*.js',
        '!jest.config.js'
    ],
    // the table, and coverage/coverage-summary.json for tests/harness/check-coverage.js
    coverageReporters: ['text', 'json-summary'],
    // A floor a few points under what was measured in December 2026 (92 % of lines, 90 % of branches,
    // 98 % of functions): it catches coverage that is no longer collected and tests that went away,
    // not a few lines more or less
    coverageThreshold: {
        global: { lines: 88, branches: 86, functions: 93 }
    },
    projects: [
        {
            displayName: 'unit',
            testEnvironment: 'jsdom',
            setupFilesAfterEnv: ['<rootDir>/tests/setup.js'],
            // every test outside the harness, wherever it is put
            testMatch: ['**/tests/**/*.test.js'],
            testPathIgnorePatterns: ['/node_modules/', '<rootDir>/tests/harness/'],
            moduleFileExtensions: ['js']
        },
        {
            displayName: 'harness',
            testEnvironment: 'node',
            setupFilesAfterEnv: ['<rootDir>/tests/harness/setup.js'],
            testMatch: ['<rootDir>/tests/harness/**/*.test.js'],
            moduleFileExtensions: ['js', 'json']
        }
    ]
};
