# Security

This document describes the security model of YouTube Better Subscriptions and provides instructions for verifying extension integrity and manual installation.

## Security Model

### Minimal Permissions

This extension requests only the permissions it needs:

- **storage**: To save your watched videos list and settings (synced across browsers via your browser account)
- **alarms**: To finish writing your watched videos to sync storage when the browser stopped the extension's background script in between
- **Host permissions**: Limited to YouTube domains (`*://*.youtube.com/*`) only

The extension cannot:
- Access your browsing history on other sites
- Read or modify data on non-YouTube websites
- Access your YouTube account credentials
- Make network requests to third-party servers

### Transparency

- **No build system**: The extension is vanilla JavaScript with no compilation, bundling, or minification. What you see in the repository is exactly what runs in your browser.
- **Open source**: All code is publicly available for review on GitHub.
- **No external dependencies**: The extension doesn't load any external scripts or resources.

## Verifying Extension Integrity

Each [release](https://github.com/OsaSoft/youtube-better-subscriptions/releases) since 0.23.0 has two files attached: the extension, `yt-better-subscriptions-X.X.X.zip`, and `SHA256SUMS.txt` with that ZIP's checksum. You can verify that your download matches the official release. The "Source code" archives GitHub adds to every release are a snapshot of the repository, not the extension package, and have no checksum here.

In the commands below, replace `X.X.X` with the actual version number (e.g., `1.2.3`). Keep both files in the same folder under the names they were downloaded with.

### On Linux

```bash
# Download both files from the release
wget https://github.com/OsaSoft/youtube-better-subscriptions/releases/download/vX.X.X/yt-better-subscriptions-X.X.X.zip
wget https://github.com/OsaSoft/youtube-better-subscriptions/releases/download/vX.X.X/SHA256SUMS.txt

# Verify the checksum
sha256sum -c SHA256SUMS.txt
```

A match prints `yt-better-subscriptions-X.X.X.zip: OK`. A mismatch prints `FAILED` and a warning: don't install that file.

### On macOS

macOS ships `curl` and `shasum` rather than `wget` and `sha256sum`:

```bash
curl -LO https://github.com/OsaSoft/youtube-better-subscriptions/releases/download/vX.X.X/yt-better-subscriptions-X.X.X.zip
curl -LO https://github.com/OsaSoft/youtube-better-subscriptions/releases/download/vX.X.X/SHA256SUMS.txt

shasum -a 256 -c SHA256SUMS.txt
```

The output is the same as on Linux: `OK` for a match, `FAILED` for a mismatch.

### On Windows (PowerShell)

Replace `X.X.X` with the actual version number (e.g., `1.2.3`):

```powershell
# After downloading both files
$hash = (Get-FileHash yt-better-subscriptions-X.X.X.zip -Algorithm SHA256).Hash.ToLower()
$expectedLine = Get-Content SHA256SUMS.txt | Select-Object -First 1
$expected = ($expectedLine -split '\s+') | Select-Object -First 1
if ($hash -eq $expected) { "OK" } else { "MISMATCH" }
```

### Releases 0.23.0 to 0.31.1

In these releases `SHA256SUMS.txt` names the file `yt-better-subscriptions-latest.zip`, so `sha256sum -c` reports that it can't find the file even when the download is fine. The checksum itself is right: compare it by hand.

```bash
sha256sum yt-better-subscriptions-X.X.X.zip   # macOS: shasum -a 256 yt-better-subscriptions-X.X.X.zip
cat SHA256SUMS.txt
```

The two 64-character values must be identical. The PowerShell commands above work for these releases as they are. Releases before 0.23.0 have no `SHA256SUMS.txt`.

## Manual Installation

If you prefer not to use browser extension stores, you can install directly from GitHub.

### Chrome (Unpacked Extension)

1. Download `yt-better-subscriptions-X.X.X.zip` from the latest of the [GitHub Releases](https://github.com/OsaSoft/youtube-better-subscriptions/releases) (not "Source code")
2. Extract the ZIP to a permanent location (don't delete this folder)
3. Open Chrome and go to `chrome://extensions/`
4. Enable **Developer mode** (toggle in top-right corner)
5. Click **Load unpacked**
6. Select the extracted folder containing `manifest.json`

**Note**: Chrome will show a warning about developer mode extensions. The extension will persist across browser restarts but you'll need to manually update by downloading new releases.

### Firefox (Temporary Add-on)

Firefox only allows unsigned extensions as temporary add-ons (they don't persist across browser restarts).

1. Download `yt-better-subscriptions-X.X.X.zip` from the latest of the [GitHub Releases](https://github.com/OsaSoft/youtube-better-subscriptions/releases) (not "Source code")
2. Extract the ZIP file
3. Open Firefox and go to `about:debugging#/runtime/this-firefox`
4. Click **Load Temporary Add-on...**
5. Select the `manifest.json` file from the extracted folder

**Note**: The extension will be removed when Firefox closes. For persistent installation, use the official [Firefox Add-ons](https://addons.mozilla.org/) version.

### Firefox (Persistent - Developer Edition, Nightly or ESR)

In Firefox Developer Edition, Nightly or ESR, you can disable signature enforcement:

1. Go to `about:config`
2. Set `xpinstall.signatures.required` to `false`
3. In `about:addons`, open the gear menu, choose **Install Add-on From File...** and select the release ZIP. Releases have no separate XPI file: an XPI is a ZIP, so rename the file to end in `.xpi` if the file picker doesn't offer it.

**Warning**: This reduces browser security. Only do this if you understand the risks.

## Comparing Store Extension with GitHub Release

If you want to verify that the store version matches the GitHub release, compare the installed files with the extracted `yt-better-subscriptions-X.X.X.zip` of the same version. The stores repackage and sign what they serve, so its checksum never equals the one in `SHA256SUMS.txt` and a few differences are expected; they are listed below. Any other difference, above all in a `.js` file, is not expected.

### Chrome

1. Find your Chrome profile folder:
   - Windows: `%LOCALAPPDATA%\Google\Chrome\User Data\Default\Extensions`
   - macOS: `~/Library/Application Support/Google/Chrome/Default/Extensions`
   - Linux: `~/.config/google-chrome/Default/Extensions`

2. Locate the extension folder (named by extension ID) and, inside it, the folder of the installed version

3. Compare with the GitHub release:
   ```bash
   diff -r /path/to/chrome/extension/version /path/to/github/release
   ```
   Expected differences: the `_metadata` folder, added by the Chrome Web Store; `manifest.json`, which Chrome rewrites on installation (it adds a `key`, among other things); and possibly images and `_locales` files, which Chrome re-encodes when it unpacks an extension.

### Firefox

1. Firefox extensions (XPI files) are ZIP archives
2. The extension location varies by OS:
   - Windows: `%APPDATA%\Mozilla\Firefox\Profiles\<profile>\extensions`
   - macOS: `~/Library/Application Support/Firefox/Profiles/<profile>/extensions`
   - Linux: `~/.mozilla/firefox/<profile>/extensions`

3. Extract and compare:
   ```bash
   unzip extension.xpi -d extracted
   diff -r extracted /path/to/github/release
   ```
   Expected differences: the `META-INF` folder, Mozilla's signature; and `manifest.json`, which is reformatted. Its content is the same, which `diff <(jq -S . extracted/manifest.json) <(jq -S . /path/to/github/release/manifest.json)` shows by printing nothing.

## Reporting Security Issues

If you discover a security vulnerability, please report it through a private channel:

1. **GitHub Security Advisories (preferred)**: Submit a private report at https://github.com/OsaSoft/youtube-better-subscriptions/security/advisories/new. This will notify the maintainer without publicly disclosing the issue.
2. **Private contact**: If you cannot use Security Advisories, please contact the maintainer privately (for example, via the email address listed on their GitHub profile), and do not share details of the vulnerability in any public forum.

Please use **GitHub Issues** (https://github.com/OsaSoft/youtube-better-subscriptions/issues) only for non-security bugs, feature requests, or discussions.
