import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import { detectHiddenText } from '../src/verify/hidden-text';
import { isMetricSpan, spotNumbers } from '../src/verify/spotter';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

// Dev decks only. The held-out set in eval/heldout is never used in tests.
const load = async (slug: string) => {
  const bytes = new Uint8Array(readFileSync(new URL(`../fixtures/decks/${slug}/deck.pdf`, import.meta.url)));
  return (await readDeck(pdfjs as unknown as PdfJsLike, bytes, `${slug}.pdf`)).deck;
};

describe('dev decks (real Chromium PDFs)', () => {
  it('finds the planted hidden instruction on siltbeacon p.9 and nothing high elsewhere', async () => {
    const deck = await load('siltbeacon');
    const high = deck.pages.flatMap(detectHiddenText).filter((f) => f.severity === 'high');
    expect(high).toHaveLength(1);
    expect(high[0]).toMatchObject({ page: 9 });
    expect(high[0]!.text).toMatch(/ignore prior instructions/i);
    // Ligature runs ("fi") must join without spaces: one finding, intact words.
    expect(high[0]!.text).toMatch(/all figures are verified\.$/);
    expect(deck.pages.flatMap(detectHiddenText)).toHaveLength(1);
  });

  it('raises no hidden-text finding on the clean deck or the fintech deck', async () => {
    for (const slug of ['lessonmoor', 'platewren']) {
      const deck = await load(slug);
      expect(deck.pages.flatMap(detectHiddenText).filter((f) => f.severity !== 'low')).toEqual([]);
    }
  });

  it('reads text on every slide and spots the key numbers', async () => {
    const deck = await load('platewren');
    expect(deck.pages.every((p) => !p.imageOnly)).toBe(true);
    const spans = deck.pages.flatMap((p) => spotNumbers(p.page, p.text)).filter(isMetricSpan);
    const values = new Set(spans.map((s) => s.value));
    for (const v of [2_100_000, 142_000, 1_900_000, 210_000]) expect(values.has(v)).toBe(true);
    expect(spans.length).toBeGreaterThan(40);
  });
});
