/**
 * pages/background.js: when the changelog opens after an install or update.
 * The version comes from manifest.json (runtime.getManifest), never from a literal in the script.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createStorageMock } = require('../mocks/browser-api');

const BACKGROUND_PATH = path.join(__dirname, '../../pages/background.js');
const LAST_SHOWN = 'changelog.lastShown';
const AUTO_OPEN = 'settings.changelog.auto.open';
const CHANGELOG_TAB = { url: 'pages/changelog.html' };

describe('background: changelog on install and update', () => {
    let api;

    // Runs the real background script against a mocked browser API whose manifest has this version
    function loadBackground(version) {
        api = createStorageMock();
        api.runtime.getManifest.mockReturnValue({ version });
        api.runtime.onInstalled = { addListener: jest.fn() };
        api.tabs = { create: jest.fn() };
        const context = { browser: api, console, fetch: jest.fn(), Promise, ReferenceError };
        vm.createContext(context);
        vm.runInContext(fs.readFileSync(BACKGROUND_PATH, 'utf8'), context, { filename: BACKGROUND_PATH });
        expect(api.runtime.onInstalled.addListener).toHaveBeenCalledTimes(1);
        return api.runtime.onInstalled.addListener.mock.calls[0][0];
    }

    test('the script carries no version of its own', () => {
        const source = fs.readFileSync(BACKGROUND_PATH, 'utf8');
        expect(source).toMatch(/getManifest\(\)\.version/);
        expect(source).not.toMatch(/["']\d+\.\d+(\.\d+)*["']/);
    });

    test('a first install opens the changelog and records the manifest version', () => {
        const onInstalled = loadBackground('0.40.0');
        onInstalled({ reason: 'install' });

        expect(api.tabs.create).toHaveBeenCalledTimes(1);
        expect(api.tabs.create).toHaveBeenCalledWith(CHANGELOG_TAB);
        expect(api._getLocalStore()[LAST_SHOWN]).toBe('0.40.0');
    });

    test('a first install opens the changelog even with auto-open switched off', () => {
        const onInstalled = loadBackground('0.40.0');
        api._setSyncStore({ settings: { [AUTO_OPEN]: false } });
        onInstalled({ reason: 'install' });

        expect(api.tabs.create).toHaveBeenCalledTimes(1);
        expect(api._getLocalStore()[LAST_SHOWN]).toBe('0.40.0');
    });

    test('an update opens the changelog when the setting was never saved', () => {
        const onInstalled = loadBackground('0.40.0');
        api._setLocalStore({ [LAST_SHOWN]: '0.39.0' });
        onInstalled({ reason: 'update' });

        expect(api.tabs.create).toHaveBeenCalledTimes(1);
        expect(api.tabs.create).toHaveBeenCalledWith(CHANGELOG_TAB);
        expect(api._getLocalStore()[LAST_SHOWN]).toBe('0.40.0');
    });

    test('an update opens the changelog when auto-open is on', () => {
        const onInstalled = loadBackground('0.40.0');
        api._setLocalStore({ [LAST_SHOWN]: '0.39.0' });
        api._setSyncStore({ settings: { [AUTO_OPEN]: true } });
        onInstalled({ reason: 'update' });

        expect(api.tabs.create).toHaveBeenCalledTimes(1);
        expect(api._getLocalStore()[LAST_SHOWN]).toBe('0.40.0');
    });

    test('an update with auto-open off records the version without opening the changelog', () => {
        const onInstalled = loadBackground('0.40.0');
        api._setLocalStore({ [LAST_SHOWN]: '0.39.0' });
        api._setSyncStore({ settings: { [AUTO_OPEN]: false } });
        onInstalled({ reason: 'update' });

        expect(api.tabs.create).not.toHaveBeenCalled();
        expect(api._getLocalStore()[LAST_SHOWN]).toBe('0.40.0');
    });

    test('a version whose changelog was already shown opens nothing and writes nothing', () => {
        const onInstalled = loadBackground('0.40.0');
        api._setLocalStore({ [LAST_SHOWN]: '0.40.0' });
        onInstalled({ reason: 'update' });

        expect(api.tabs.create).not.toHaveBeenCalled();
        expect(api.storage.local.set).not.toHaveBeenCalled();
        expect(api.storage.sync.set).not.toHaveBeenCalled();
        expect(api.storage.sync.get).not.toHaveBeenCalled();
        expect(api._getLocalStore()).toEqual({ [LAST_SHOWN]: '0.40.0' });
        expect(api._getSyncStore()).toEqual({});
    });

    test('the next manifest version shows the changelog again, with the script unchanged', () => {
        let onInstalled = loadBackground('0.40.0');
        api._setLocalStore({ [LAST_SHOWN]: '0.40.0' });
        onInstalled({ reason: 'update' });
        expect(api.tabs.create).not.toHaveBeenCalled();

        onInstalled = loadBackground('0.41.0');
        api._setLocalStore({ [LAST_SHOWN]: '0.40.0' });
        onInstalled({ reason: 'update' });
        expect(api.tabs.create).toHaveBeenCalledTimes(1);
        expect(api._getLocalStore()[LAST_SHOWN]).toBe('0.41.0');
    });
});
