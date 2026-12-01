#!/usr/bin/env node
// Checks each <dir>/*/answer-key.json against its deck.pdf as pdf.js reads it:
// page count matches, and every quote is found on the pages it names
// (whitespace-insensitive). Prints counts and failing item ids only, never
// quote text, so it can be run on the held-out set without revealing it.
// Usage: node tools/check-answer-keys.mjs fixtures/decks eval/heldout
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

const squash = (s) => s.replace(/\s+/g, '').toLowerCase();

async function pageTexts(pdfPath) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(pdfPath)), isEvalSupported: false }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    pages.push(squash(content.items.map((it) => ('str' in it ? it.str : '')).join('')));
  }
  return pages;
}

let failed = false;
const report = [];
for (const dir of process.argv.slice(2)) {
  for (const slug of readdirSync(dir).sort()) {
    const keyPath = resolve(dir, slug, 'answer-key.json');
    const pdfPath = resolve(dir, slug, 'deck.pdf');
    if (!existsSync(keyPath)) continue;
    const key = JSON.parse(readFileSync(keyPath, 'utf8'));
    const row = { deck: `${dir}/${slug}`, planted: key.planted.length, clean: key.clean.length, pages: key.pages };
    if (!existsSync(pdfPath)) {
      row.error = 'deck.pdf missing (run tools/build-fixtures.mjs)';
      failed = true;
      report.push(row);
      continue;
    }
    const pages = await pageTexts(pdfPath);
    row.pdfPages = pages.length;
    if (pages.length !== key.pages) failed = true;
    const missing = [];
    for (const item of [...key.planted, ...key.clean]) {
      for (const quote of item.quotes) {
        const q = squash(quote);
        const found = item.pages.some((p) => pages[p - 1]?.includes(q));
        if (!found) missing.push(item.id);
      }
    }
    row.quotesMissing = [...new Set(missing)];
    if (missing.length) failed = true;
    report.push(row);
  }
}
console.log(JSON.stringify(report, null, 1));
process.exit(failed ? 1 : 0);
