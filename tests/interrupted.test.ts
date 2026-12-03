import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { EngineError, type Engine, type EngineErrorKind } from '../src/engine/types';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import { interruption } from '../src/pipeline/interrupted';
import { auditDeck } from '../src/pipeline/pipeline';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

const failing = (kind: EngineErrorKind): Engine => ({
  id: 'mock',
  model: 'failing',
  generate: () => Promise.reject(new EngineError(kind, kind)),
});

async function platewren() {
  const bytes = new Uint8Array(readFileSync(new URL('../fixtures/decks/platewren/deck.pdf', import.meta.url)));
  return (await readDeck(pdfjs as unknown as PdfJsLike, bytes, 'platewren')).deck;
}

describe('interruption', () => {
  it('marks a run cut short by the quota, although a report is still built', async () => {
    const { report, run } = await auditDeck(await platewren(), failing('quota'), {}, { sleep: async () => {} });
    expect(report).toBeDefined();
    expect(interruption(run)).toMatch(/quota/);
  });

  it('keeps a run whose answer was refused: that is the pipeline’s own result', async () => {
    const { run } = await auditDeck(await platewren(), failing('safety'), {}, { sleep: async () => {} });
    expect(run.calls.some((c) => c.status === 'error')).toBe(true);
    expect(interruption(run)).toBeUndefined();
  });
});
