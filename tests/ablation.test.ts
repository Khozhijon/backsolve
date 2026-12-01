import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import type { Deck } from '../src/ingest/types';
import { ABLATION, auditDeck } from '../src/pipeline/pipeline';
import { PLATEWREN, scriptedModel } from '../src/dev/scripted';
import { deckSlugs, EVAL_SETS } from '../tools/eval-save-plugin';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

const load = async (slug: string): Promise<Deck> => {
  const bytes = new Uint8Array(readFileSync(new URL(`../fixtures/decks/${slug}/deck.pdf`, import.meta.url)));
  return (await readDeck(pdfjs as unknown as PdfJsLike, bytes, `${slug}.pdf`)).deck;
};

describe('pre-registered ablation configs', () => {
  it('rules: no model call at all; the hidden-text check still runs; never a clean card', async () => {
    const deck = await load('siltbeacon');
    const { report, run } = await auditDeck(deck, scriptedModel([]), { asOfYear: 2026, ...ABLATION.rules });
    expect(run.status).toBe('done');
    expect(run.totals.calls).toBe(0);
    expect(report!.findings.some((f) => f.category === 'hidden_text' && f.severity === 'high')).toBe(true);
    expect(report!.notChecked.join(' ')).toMatch(/switched off/);
    expect(report!.clean).toBe(false);
  });

  it('each config adds one agent: rules → reader → auditor → full', async () => {
    const deck = await load('platewren');
    const agents = async (c: keyof typeof ABLATION) => {
      const { run } = await auditDeck(deck, scriptedModel(PLATEWREN), { asOfYear: 2026, ...ABLATION[c] });
      return [...new Set(run.calls.map((x) => x.agent))];
    };
    expect(await agents('rules')).toEqual([]);
    expect(await agents('reader')).toEqual(['reader']);
    expect(await agents('auditor')).toEqual(['reader', 'auditor']);
    expect(await agents('full')).toEqual(['reader', 'auditor', 'skeptic']);
  });

  it('the eval server lists deck ids of the dev set only by folder name', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    expect(EVAL_SETS.dev).toBe('fixtures/decks');
    expect(deckSlugs(root, 'dev')).toEqual(['lessonmoor', 'platewren', 'siltbeacon']);
    expect(deckSlugs(root, 'nope')).toEqual([]);
  });
});
