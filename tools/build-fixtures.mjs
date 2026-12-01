#!/usr/bin/env node
// Renders every <dir>/*/deck.html to deck.pdf with headless Chromium (one slide per page).
// Usage: node tools/build-fixtures.mjs fixtures/decks eval/heldout
// Chromium cannot run inside the Claude Code sandbox; run this in a normal terminal.
import { createRequire } from 'node:module';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0';

function loadPlaywright() {
  const roots = [process.cwd(), process.env.PLAYWRIGHT_ROOT].filter(Boolean);
  for (const root of roots) {
    try {
      return createRequire(join(resolve(root), 'package.json'))('playwright');
    } catch {
      /* try next */
    }
  }
  throw new Error('playwright not found: npm i -D playwright, or set PLAYWRIGHT_ROOT to a folder that has it');
}

const dirs = process.argv.slice(2);
if (dirs.length === 0) {
  console.error('usage: node tools/build-fixtures.mjs <dir> [<dir> ...]');
  process.exit(2);
}

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true });
const results = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  for (const dir of dirs) {
    for (const slug of readdirSync(dir).sort()) {
      const html = resolve(dir, slug, 'deck.html');
      if (!existsSync(html)) continue;
      await page.goto(pathToFileURL(html).href, { waitUntil: 'load' });
      const slides = await page.locator('section.slide').count();
      const out = resolve(dir, slug, 'deck.pdf');
      await page.pdf({
        path: out,
        width: '1280px',
        height: '720px',
        printBackground: true,
        margin: { top: '0', right: '0', bottom: '0', left: '0' },
        preferCSSPageSize: true,
      });
      results.push({ deck: `${dir}/${slug}`, slides });
    }
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify(results));
