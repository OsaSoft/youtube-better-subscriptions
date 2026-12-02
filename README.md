# Youtube better subscriptions

[![Tests](https://github.com/OsaSoft/youtube-better-subscriptions/actions/workflows/test.yml/badge.svg)](https://github.com/OsaSoft/youtube-better-subscriptions/actions/workflows/test.yml)
[![GitHub release](https://img.shields.io/github/v/release/OsaSoft/youtube-better-subscriptions)](https://github.com/OsaSoft/youtube-better-subscriptions/releases/latest)

This plugin aims to make navigating YouTube's subscription grid easier by allowing users to hide watched videos.
This plugin is in early development and will often change and (hopefully) include new features.

Available for Firefox: https://addons.mozilla.org/cs/firefox/addon/youtube-better-subscriptions/

Available for Chrome: https://chrome.google.com/webstore/detail/better-subscriptions-for/fkchdogohkjpnhfkganifkbbjcjofbjf


The icon for the marked watched Button is based on: https://commons.wikimedia.org/wiki/File:OOjs_UI_icon_eye.svg published under the CC-BY-SA-3.0, the modified version is licensed under CC-BY-SA-4.0

The icon for the settings Button is taken based on: https://commons.wikimedia.org/wiki/File:OOjs_UI_icon_settings.svg published under the MIT licence, , the modified version is licensed under MIT

The addon as a whole is still licensed under the GPLv3

## Contribution guidelines
- Please follow code style conventions set across the project. Ie, use `let` instead of `var`, use proper opening and closing curly braces for `if`s, etc
  - If your IDE doesnt automatically apply settings from .editorconfig, please take care that you indent using spaces, not tabs.
- Branch off and create Pull Requests from the master branch

### How to add a language
The interface follows the browser's language unless another one is chosen in Settings > General > Language, with English as the fallback. Every text lives in `_locales/<language>/messages.json`; `_locales/en/messages.json` is the source.

1. Copy `_locales/en/messages.json` to `_locales/<code>/messages.json`, where `<code>` is a [locale code the browsers accept](https://developer.chrome.com/docs/extensions/reference/api/i18n#locales), e.g. `fr` or `pt_BR`.
2. Translate the `message` values only. Keep the keys, the `description`s (they tell you where a text appears) and the `placeholders` as they are, and keep every `$NAME$` placeholder in the translated text (move it wherever your grammar needs it).
3. Set the `locale` message to your language's code with a hyphen (`fr`, `pt-BR`). It picks the plural rules and the number and list format.
4. Keys ending in `_one` and `_other` are the plural forms of one message. If your language has more forms ([CLDR plural rules](https://www.unicode.org/cldr/charts/latest/supplemental/language_plural_rules.html): `zero`, `two`, `few`, `many`), add them next to them with the same placeholders, e.g. `settings_toastExported_few`. `_other` is used for any form that's missing.
5. Leave `extName` and `extDescription` out (the store listings stay in English) unless the store listing should be translated too.
6. Keep the labels of the buttons that sit in YouTube's header (`subs_hideWatched`, `subs_markAllWatched`, `subs_exceptionShow…`) short: the header has little room, and longer labels squeeze YouTube's search box.
7. Add the language to the Language setting, by its own name (`Français`): `UI_LANGUAGES` in `util.js`, `UI_LANGUAGE_CODES` in `pages/background.js` and an `<option>` in `pages/settings/settings.html`.
8. Run `npx jest`: it fails on a key English doesn't have, on placeholders that differ from English, on invalid JSON and on a language missing from the setting.
9. Load the extension unpacked and check it in your language: pick it in Settings > General > Language, or start Chrome with `--lang=<code>` (in Firefox set `intl.locale.requested` to `<code>` in `about:config` and restart).
