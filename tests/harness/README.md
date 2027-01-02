# Page harness

Runs the extension the way a browser does, inside Jest: every page is one global scope with its
own document, the scripts are loaded from `manifest.json` or from the page's HTML in their real
order, several pages share one asynchronous storage, and time is virtual.

Use it for anything that involves more than one file, more than one page, storage timing or time.
The older helpers (`tests/helpers/load-source.js`, `tests/mocks/browser-api.js`) load each file in
a context of its own with a synchronous storage mock: fine for a pure function, blind to load
order, shared state and races.

```js
const { createWorld } = require('../harness');   // from tests/harness/<dir>/x.test.js: require('..')

test('a video marked in one tab is hidden in the other after the sync', async () => {
    const world = createWorld({ background: true });
    const tabA = await world.openTab('https://www.youtube.com/feed/subscriptions', { name: 'tabA', fixture: 'subscription-feed-2026.html' });
    const tabB = await world.openTab('https://www.youtube.com/feed/subscriptions', { name: 'tabB', fixture: 'subscription-feed-2026.html' });
    await world.advance(1000);

    tabA.click(tabA.$('a[href*="testVid_001"]').closest('ytd-rich-item-renderer').querySelector('#osasoft-better-subscriptions_mark-watched'));
    await world.advance(1000);                      // the writer in the background syncs it

    expect(world.storage.sync.vw_0).toHaveLength(1);
    expect(tabB.get('watchedVideos')).toHaveProperty('wtestVid_001');
    await world.advance(3000);                      // tab B's next scan of the feed
    expect(tabB.$('a[href*="testVid_001"]').closest('ytd-rich-item-renderer').style.display).toBe('none');
});
```

Tests live in `tests/harness/**/*.test.js` and run with `npx jest` like the others (Jest project
"harness", Node environment; `npx jest tests/harness` for these only). After every test each world
it made, closed or not, is settled, checked and closed (`setup.js`): an error in a context that the
test didn't claim, a storage rule that never matched, an operation left held or a page that wrote the
watch history (`vw_*`) to `sync` itself fails the test.

## The world

`createWorld(options)` is one browser profile with the extension installed.

| Option | Default | |
|---|---|---|
| `sync`, `local` | `{}` | what the two storage areas hold at the start |
| `now` | 2026-12-01 12:00:00 UTC | virtual time at the start, ms |
| `flavour` | `"chrome"` | or `"firefox"`, see [Flavours](#flavours) |
| `locale` | `"en"` | the browser's UI language (`i18n.getMessage` reads `_locales`) |
| `order` | `"events-first"` | or `"answer-first"`: whether `storage.onChanged` or the caller's answer comes first |
| `eventsPerKey` | `false` | one `onChanged` event per changed key of an operation |
| `manifest` | the checkout's | an object used in place of `manifest.json` |
| `root` | `YBS_SOURCE_ROOT` or this checkout | the checkout the extension is loaded from |
| `background` | `false` | start the background at once, as a browser does: needed for anything that reaches `sync` (the history's writer lives there) |
| `echo` | `false` | print the contexts' console output (or `YBS_HARNESS_ECHO=1`) |

| | |
|---|---|
| `await world.openTab(url, {name, fixture, body, html, active})` | a tab; runs the manifest's content scripts if `url` matches. `fixture` is a file of `tests/fixtures` used as `<body>` |
| `await world.openPage(file, {name, search, yieldBetweenScripts})` | an extension page from its HTML file, e.g. `"pages/changelog.html"` |
| `await world.openSettings()`, `await world.openPopup()` | the manifest's options page and popup (the popup belongs to the active tab) |
| `world.startBackground()` | the background script; `background.install({reason: "install"})` fires `runtime.onInstalled`, `background.startup()` `runtime.onStartup` |
| `world.stopBackground()` | stops it as the browser does with an idle one: what it was doing never continues, and the next event it had a listener for (a storage change, a message, an alarm) starts it again. `background.close()` instead: it is gone and nothing starts it but `startBackground()` |
| `world.alarms` | the alarms set with `alarms.create`: `{name, scheduledTime, periodInMinutes}` |
| `world.openBlank(name)` | an empty extension page without scripts: a bare `context.api` to probe |
| `world.activate(tab)` | makes a tab the active one |
| `await world.settle()` | runs everything that is ready, without moving time |
| `await world.advance(ms)` | moves time, running due timers in order and settling around each |
| `world.now()` | virtual time, ms |
| `world.storage` | the storage: state, log and control, see [Storage](#storage) |
| `world.messages` | every message sent: `{from, to, message, response, error, answered}` |
| `world.createdTabs`, `world.optionsPageOpened` | what the extension asked the browser to open (`tabs.create`, `runtime.openOptionsPage`) |
| `world.errors`, `world.claimErrors(matcher, filter)`, `world.takeErrors(…)` | see [Errors](#errors) |
| `world.uncheckedLastErrors` | failed calls whose callback never read `runtime.lastError` |

## Contexts

A context is one global scope: a tab's content scripts, an extension page, or the background.

| | |
|---|---|
| `context.name`, `context.kind` | `"content"`, `"page"` or `"background"` |
| `context.scripts` | the files evaluated, in order, relative to the checkout |
| `context.window`, `context.document` | the jsdom window and document (not in Chrome's background) |
| `context.get("name")` | the current value of a top-level `let`/`const`/`class` of the scripts |
| `context.eval(code)` | runs code in the scripts' scope |
| `context.window.someFunction()` | top-level functions are properties of the window |
| `context.$(selector)`, `context.$$(selector)` | `querySelector`, and `querySelectorAll` as an array |
| `context.click(selectorOrElement)` | a user's click |
| `context.fill(selectorOrElement, value)` | sets a field (or checks a box) and fires `input` and `change` |
| `context.api` | the context's `chrome` object, for calling the extension API from the test |
| `context.console.log`, `.warn` | what the scripts logged (`console.error` is an [error](#errors)) |
| `context.navigations` | how often the page tried to reload or navigate itself (`location.reload()`) |
| `context.url()`, `context.close()` | |
| `tab.navigate(url, {body, fixture})` | a navigation inside YouTube: `yt-navigate-start`, new URL (and body), `yt-navigate-finish`. For one that never finishes, dispatch the start yourself: `tab.document.dispatchEvent(new tab.window.Event('yt-navigate-start'))` |
| `tab.tabId` | the id `tabs.sendMessage` takes |

How pages load:

- **Content scripts**: the files of every `content_scripts` entry whose `matches` fit the URL, in
  the manifest's order, each a separate classic script in the tab's one scope, with the document
  complete (`document_idle`) and a microtask checkpoint after each. An exception in one file is recorded and the next still runs, as in
  the browser. A tab outside `matches` gets no scripts and no `chrome`.
- **Extension pages**: the `<script src>` tags of the HTML in document order while
  `document.readyState` is `"loading"`, deferred ones after parsing, then `DOMContentLoaded` and
  `load`, once each. Inline scripts don't run (Manifest V3's CSP) and are reported.
  `yieldBetweenScripts: true` lets storage answers and messages arrive before each tag, which a
  browser may do while it fetches the next script. Extension pages share one `localStorage` and one
  `navigator.locks` (`request(name, task)`, exclusive locks only).
- **Background**: Chrome runs `background.service_worker` in a scope without `window` and
  `document`, with `importScripts()`; Firefox runs `background.scripts` in a page.

## Storage

`chrome.storage.sync` and `.local` of every context are one store. A call goes through three
stages, each a separate task, so other contexts' work can land in between:

1. **apply**: the browser carries it out. A read takes its snapshot; a write is checked against
   the quotas, then changes the store or fails as a whole.
2. **event**: `storage.onChanged` reaches each context, the writer's too (one task per context).
3. **answer**: the caller's callback runs or its promise settles.

Nothing is answered in the calling stack or its microtasks: `await world.settle()`. That goes for
loading too: `openTab()`, `openPage()`, `openSettings()` and `openPopup()` return once the scripts
have run and the load events have fired; what the page reads from storage arrives with the next
`settle()` or `advance()`.

A call that fails and whose callback never reads `runtime.lastError` is not an error of the
context (Chrome only logs it): it is listed in `world.uncheckedLastErrors` and fails nothing. What
the extension does next may well be an error, e.g. a `TypeError` on the `undefined` items.

Limits, as documented by
[Chrome](https://developer.chrome.com/docs/extensions/reference/api/storage) and
[MDN](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/storage/sync)
(read 2026-12-25): `sync` holds 102,400 bytes in total, 8,192 per item and 512 items, an item's
size being its key plus its value as JSON, in UTF-8 bytes. Chrome adds 120 writes a minute and
1,800 an hour for `sync` and 10,485,760 bytes for `local`. Two details follow Chromium's source
rather than the documentation: the write limits are kept per function (`set`, `remove` and `clear`
each have their own, shared by all contexts), and Chrome measures the JSON its own writer
produces, in which `<`, U+2028 and U+2029 take six bytes each. A value is unchanged, and fires no
event, when it is the same JSON value whatever the order of its object properties. A write over a limit changes nothing, fires no event, and fails with the browser's
message (`runtime.lastError` inside the callback only, or a rejected promise).

| | |
|---|---|
| `world.storage.sync`, `.local` | a copy of the area as it is now |
| `world.storage.seed(area, items)` | puts items in directly: no quota, no event |
| `world.storage.bytesInUse(area)` | as the quota counts them |
| `world.storage.ops(match?)` | every call so far: `{context, area, method, keys, form, items, applied, answered, error, changed, at}` |
| `world.storage.hold(match)` | holds the matching operation; returns a gate: `gate.held` (the operations waiting, as `ops()` records them), `gate.count`, `gate.release()`, `gate.fail(message)`, `gate.drop()` |
| `world.storage.fail(match, message)` | the operation is not applied; the caller gets the error, and `undefined` items for a `get` |
| `world.storage.drop(match)` | the step never happens: stage `"apply"` = lost before it is carried out, `"answer"` = carried out but the caller never hears, `"event"` = that context never gets the event |
| `world.storage.remoteChange({set, remove})` | a change from another device: `sync` changes, every context gets the event, nobody is answered |
| `world.storage.order`, `.eventsPerKey` | the world options, changeable mid-test |

A `match` is `{stage, context, area, method, key, form, to, where, nth, times}`:

- `stage`: `"apply"` (default), `"answer"` or `"event"`; `to`: for `"event"`, the receiving context;
- `context`: the caller's name; `area`: `"sync"`/`"local"`; `method`: `"get"`, `"set"`, `"remove"`, `"clear"`;
- `key`: one of the operation's keys (at the event stage: of the event's), or `null` for a
  whole-area call (`get(null)`, `clear()`, and the events of a `clear()`);
- `form`: `"callback"` or `"promise"`; `where`: `op => boolean`;
- `nth`: act from the nth match on (default 1); `times`: how many operations to act on (default 1).
  Every rule counts every operation it matches, also one another rule acted on.

To reorder two writes, hold both and release them in the order you want. For a read answered
after a newer write, hold the read at `stage: "answer"`.

## Messaging

Routed as browsers do, with one top-level frame per tab:

- `runtime.sendMessage(message)` from a content script reaches the background and the open
  extension pages; from an extension page, the other extension contexts. Never content scripts,
  never the sender.
- `tabs.sendMessage(tabId, message)` reaches that tab's content script. Content scripts have no
  `chrome.tabs` and no `runtime.openOptionsPage`.
- Listeners get `(message, sender, sendResponse)`; `sender` is `{id, url, origin}` plus
  `{tab, frameId}` for a content script. Messages and responses are JSON copies.
- The first valid `sendResponse` wins. A context may answer while its listeners run; afterwards
  only if one of them returned `true`. A receiver that returned `true` and closes without
  answering fails the call ("…the message channel closed before a response was received").
- No listener at all: the call fails with "Could not establish connection. Receiving end does
  not exist." Listeners that don't answer: `undefined` (promise form) or "The message port closed
  before a response was received." in `runtime.lastError` (callback form).
- `tabs.query({active})`, `tabs.get(id)`; `tabs.create()` and `runtime.openOptionsPage()` are
  recorded, the page is not opened.

## Clock

`Date`, `setTimeout`, `setInterval`, `requestAnimationFrame` (a frame every 16 ms) and
`performance.now()` of every context read one virtual clock that only `world.advance(ms)` moves.
As in browsers, a timer set from more than five nested timers waits at least 4 ms, and a context
can cancel only its own timers.
`alarms` (create, get, clear, onAlarm; only with the manifest's permission) run on the same clock and
outlive the background.
Storage answers, events and messages are tasks without a delay: `settle()` runs them at the
current time. Nothing waits for real time.

## Errors

Each of these is recorded in `world.errors` as `{context, kind, text, error, where}`:

| `kind` | |
|---|---|
| `uncaught` | an exception while a script loads, in a timer, an event listener, an observer, or a callback or listener of the extension API |
| `rejection` | an unhandled promise rejection |
| `console.error` | including what the extension's own `logError()` prints |
| `load`, `csp` | a script file that doesn't exist; an inline script |

A closed context does nothing more: what its code tries while the page is torn down (timers,
storage and API calls, errors) is dropped.

A test that expects one says so: `world.claimErrors(/text/, {context, kind})` removes the matching
entries and throws if there are none. `world.takeErrors(…)` is the same without the throw.

## Known bugs

```js
const { knownBug } = require('..');

knownBug('issue or audit reference', 'what the extension should do',
    async () => { /* scenario: must work; check its steps with expect() */ return { world }; },
    ({ world }) => { expect(world.storage.sync.x).toBe(1); });   // fails while the bug is there
```

The test passes while the final expectation fails with an assertion error and fails with "no
longer reproduces" once it holds; then turn it into a plain `test()`. Unlike `test.failing`, an
exception in the scenario, an unclaimed error or an unused storage rule fails it.
`YBS_KNOWN_BUGS=show npx jest tests/harness` runs them as ordinary tests, to see expected against
received.

## Flavours

| | `"chrome"` (default) | `"firefox"` |
|---|---|---|
| namespaces | `chrome` | `browser` and `chrome` (the same object) |
| extension URLs | `chrome-extension://<id>/` | `moz-extension://<uuid>/` |
| background | service worker, no document | page with a document |
| `sync` write limits | 120/minute, 1,800/hour | none |
| `local` quota | 10,485,760 bytes | none |
| `onChanged` after `set()` | changed keys only | every key of the call |
| quota error | `QUOTA_BYTES quota exceeded` etc. | `QuotaExceededError: …` |
| limits as properties (`sync.QUOTA_BYTES`) | yes | no |
| a listener answering with a promise | ignored (`promiseListeners: true` to allow) | honoured |

## Another checkout

`YBS_SOURCE_ROOT=/path/to/checkout npx jest tests/harness/audit` loads the manifest, the HTML,
the scripts and `_locales` from that checkout: to see a test fail on the commit before a fix. The
path is printed once.

## Coverage

`npm run test:coverage` uses V8's coverage (`coverageProvider: "v8"`), which sees code evaluated
in `vm` contexts: the page harness's and the older helpers'. It fails under the floor in
`jest.config.js`.

`npm run test:coverage:harness` measures the harness tests alone, into `coverage/harness`, and
`node tests/harness/check-coverage.js` then checks that every script the manifest and the pages'
HTML name was measured there: a file at 0 % is one the harness no longer loads, or loads under a
name coverage can't attribute (the harness evaluates each file under its `file://` URL).
`pageContext.js` is not on that list: it runs in YouTube's page, not in a context here, and is
covered by the older tests only.

## Where to look

| Capability | Example |
|---|---|
| content scripts in manifest order, one scope | `examples/loading.test.js` → "content scripts" |
| extension pages from their HTML, lifecycle | `examples/loading.test.js` → "extension pages" |
| background, install and update | `examples/loading.test.js` → "the background" |
| several contexts over one storage | `examples/contexts-and-messaging.test.js` → "contexts of one profile" |
| message routing; popup ↔ content script; tab ↔ background | `examples/contexts-and-messaging.test.js` |
| asynchronous storage, limits, change events | `examples/storage.test.js` |
| hold, reorder, drop, fail, another device's write | `examples/storage.test.js` → "controlling single operations" |
| stopping the background, what starts it again, alarms | `examples/background.test.js` |
| two devices exchanging `sync` | `history/helpers.js` → `SyncServer`, `history/devices.test.js` |
| the clock; the writer's 250 ms and the 3 s scan | `examples/clock.test.js` |
| the 2 s first-install timeout; a failing first read | `audit/audit-findings.test.js` → "(vii)" |
| error capture, `knownBug` | `examples/errors.test.js` |
| the history's writer: races, a background stopped at every step, the settings page's commands, write budget | `history/*.test.js` |
| two tabs racing, a clear from another device, a stale settings form | `audit/audit-findings.test.js` |
| regression tests run against an older checkout | `audit/regressions.test.js` |
| failed reads, lost updates between pages, abandoned navigations | `audit/hunt-findings.test.js` |
| a storage answer between two script tags | `audit/harness-findings.test.js` |

## Not modelled

- The page's own world: `pageContext.js`, which the extension injects into YouTube's page, is not
  run. A test dispatches the events it would send.
- Layout: jsdom has no rendering (`getBoundingClientRect()` is all zeros; `IntersectionObserver`
  and `ResizeObserver` never report). `context.notImplemented` lists jsdom features a page hit.
- The parser's position: every element of an extension page exists when its first script runs
  (a script in `<head>` sees `document.body`).
- Frames, ports (`runtime.connect`), the `extensionId`/`options` arguments of `sendMessage`,
  `storage.session`, `storage.managed`, permissions, and every API the extension doesn't use.
- When a browser stops the background: a test does it (`world.stopBackground()`).
- Downloads and file inputs: a test catches the click on the `<a download>` the extension makes,
  and sets a file input's files itself.
- The network: `fetch` and synchronous `XMLHttpRequest` serve the extension's own files only
  (to a content script only those in `web_accessible_resources`); everything else fails.
- The `load` event is dispatched at the window, with the window as its target (a browser's has
  the document). Several background scripts (Firefox) run without a microtask checkpoint between.
- Chrome's write limits are modelled as Chromium does (a bucket that refills a fixed time after
  its first use), not measured against a real browser. Firefox's `local` limits (IndexedDB's) are
  not modelled.
- A second device in the same world: another device is `remoteChange()`, or a second world.
- Real YouTube: tabs hold the fixtures of `tests/fixtures`, which go stale as YouTube changes.
