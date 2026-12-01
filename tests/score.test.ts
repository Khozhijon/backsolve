import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import { auditDeck } from '../src/pipeline/pipeline';
import { FINDING_CATEGORIES } from '../src/schema/finding';
import { LESSONMOOR, PLATEWREN, scriptedModel } from '../src/dev/scripted';
import { FAMILY, scoreDeck, summarise } from '../tools/score.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

// Dev decks only. The held-out set is never read by tests.
const fixture = (slug: string) => new URL(`../fixtures/decks/${slug}/`, import.meta.url);
const key = (slug: string) => JSON.parse(readFileSync(new URL('answer-key.json', fixture(slug)), 'utf8'));
const audit = async (slug: string, table: Parameters<typeof scriptedModel>[0], opts = {}) => {
  const bytes = new Uint8Array(readFileSync(new URL('deck.pdf', fixture(slug))));
  const deck = (await readDeck(pdfjs as unknown as PdfJsLike, bytes, `${slug}.pdf`)).deck;
  const { report, run } = await auditDeck(deck, scriptedModel(table, opts), { asOfYear: 2026 });
  // Round-trip through JSON, as the exported file would be.
  return JSON.parse(JSON.stringify({ report, trace: run }));
};

describe('eval scorer (dev decks)', () => {
  it('has a family for every finding category', () => {
    for (const c of FINDING_CATEGORIES) expect(FAMILY[c]).toBeTruthy();
  });

  it('platewren: counts planted items found, with no clean item flagged', async () => {
    const s = scoreDeck(key('platewren'), await audit('platewren', PLATEWREN));
    expect(s.planted).toBe(7);
    expect(s.found).toBeGreaterThanOrEqual(5);
    expect(s.found + s.missed.length).toBe(7);
    expect(s.cleanFlagged).toEqual([]);
    expect(s.cost.calls).toBeGreaterThan(0);
    expect(s.hiddenTextCaught).toBeNull();
  });

  it('siltbeacon: the hidden line is caught even with an empty Reader', async () => {
    const s = scoreDeck(key('siltbeacon'), await audit('siltbeacon', []));
    expect(s.hiddenTextCaught).toBe(true);
  });

  it('lessonmoor: nothing planted, nothing flagged', async () => {
    const s = scoreDeck(key('lessonmoor'), await audit('lessonmoor', LESSONMOOR, { auditorFinds: false }));
    expect(s.planted).toBe(0);
    expect(s.cleanFlagged).toEqual([]);
    expect(s.unmatchedMediumHigh).toEqual([]);
  });

  it('flags a clean item when a serious finding cites its quote, and a stray finding as unmatched', () => {
    const k = { deck: 'x', planted: [{ id: 'x-P1', category: 'runway', pages: [3], quotes: ['Runway 9 months'] }], clean: [{ id: 'x-C1', pages: [5], quotes: ['CAC $90'] }] };
    const claim = (id: string, page: number, quote: string) => ({ id, page, quote, verification: { page } });
    const finding = (id: string, category: string, pages: number[], claimIds: string[], severity = 'high') => ({ id, category, severity, pages, claimIds });
    const report = {
      deck: { name: 'x.pdf' },
      claims: [claim('c1', 5, 'CAC $90'), claim('c2', 3, 'Runway 9 months')],
      findings: [finding('F1', 'unit_economics', [5], ['c1']), finding('F2', 'runway', [3], ['c2']), finding('F3', 'growth', [7], [], 'low')],
      rejected: [],
    };
    const s = scoreDeck(k, { report });
    expect(s).toMatchObject({ found: 1, foundMediumHigh: 1, cleanFlagged: ['x-C1'], unmatchedMediumHigh: ['F1'], unmatchedLow: ['F3'] });
    expect(summarise([s])).toMatchObject({ recall: 1, cleanFlagged: 1, unmatchedMediumHigh: 1, hiddenTextCaught: true });
  });
});
