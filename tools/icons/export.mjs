#!/usr/bin/env node
// Export the extension icon from its SVG source to the PNG sizes the manifest uses.
//
//   node tools/icons/export.mjs
//
// Sources (in icons/):
//   icon.svg        - full artwork, used for 48 and 128
//   icon-small.svg  - simplified artwork for 16 and 32 (falls back to icon.svg)
// Output: icons/icon-16.png, icon-32.png, icon-48.png, icon-128.png
//
// The 128px icon follows the Chrome Web Store guidance: the artwork sits inside
// transparent padding (ART_128 px of artwork, the rest is padding). The small sizes
// fill the whole canvas so they stay legible in the toolbar.
// Rendering uses Playwright's Chromium (already a dev dependency for the visual harness).

import { chromium } from 'playwright';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ICONS = resolve(dirname(fileURLToPath(import.meta.url)), '../../icons');
const SIZES = [16, 32, 48, 128];
const ART_128 = 96;

// Rasterise one SVG to a PNG buffer: `size` px canvas, artwork `art` px centred on it.
export async function rasterize(page, svg, size, art = size) {
    const pad = (size - art) / 2;
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">
        <div style="width:${art}px;height:${art}px;padding:${pad}px">${svg
            .replace(/<\?xml[^>]*>/, '')
            .replace(/<svg\b/, `<svg width="${art}" height="${art}" style="display:block"`)}</div>
        </body></html>`);
    return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
}

export async function withPage(fn) {
    const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chromium' }));
    try {
        const page = await browser.newPage({ deviceScaleFactor: 1 });
        return await fn(page);
    } finally {
        await browser.close();
    }
}

async function main() {
    const full = readFileSync(join(ICONS, 'icon.svg'), 'utf8');
    const smallPath = join(ICONS, 'icon-small.svg');
    const small = existsSync(smallPath) ? readFileSync(smallPath, 'utf8') : full;
    await withPage(async page => {
        for (const size of SIZES) {
            const svg = size <= 32 ? small : full;
            const png = await rasterize(page, svg, size, size === 128 ? ART_128 : size);
            writeFileSync(join(ICONS, `icon-${size}.png`), png);
            console.log(`icons/icon-${size}.png`);
        }
    });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main();
}
