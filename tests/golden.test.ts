import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { noLiveEngine, RecordingEngine } from '../src/engine/recording';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import { auditDeck } from '../src/pipeline/pipeline';
import type { GoldenFile } from '../src/ui/golden';
import { PIPELINE_VERSION } from '../src/version';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

/**
 * Every recording in fixtures/golden must replay to a finished audit with no live call. It fails after a
 * prompt, tool or pipeline-version change, on purpose: record the sample again with the eval runner.
 */
const dir = new URL('../fixtures/golden/', import.meta.url);
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : [];

describe('golden recordings (replay of real model answers)', () => {
  it('only holds recordings of bundled sample decks', () => {
    for (const f of files) expect(existsSync(new URL(`../fixtures/decks/${f.replace(/\.json$/, '')}/deck.pdf`, import.meta.url))).toBe(true);
  });

  it.each(files)('%s replays to a finished audit with no live call', async (file) => {
    const g = JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as GoldenFile;
    expect(g.pipelineVersion).toBe(PIPELINE_VERSION);
    const bytes = new Uint8Array(readFileSync(new URL(`../fixtures/decks/${g.deck}/deck.pdf`, import.meta.url)));
    const { deck } = await readDeck(pdfjs as unknown as PdfJsLike, bytes, `${g.deck}.pdf`);
    const engine = new RecordingEngine(noLiveEngine('firebase', g.model), g.recording);
    const { report, run } = await auditDeck(deck, engine, { asOfYear: new Date(g.recordedAt).getFullYear() });
    expect(run.calls.filter((c) => c.status !== 'ok')).toEqual([]);
    expect(run.status).toBe('done');
    expect(report!.model).toBe(g.model);
    expect(engine.live).toBe(0);
  });

  it('the question on the home page is the one in the Platewren recording, word for word', () => {
    const app = readFileSync(new URL('../src/ui/App.tsx', import.meta.url), 'utf8');
    const shown = /<strong>An investor will ask:<\/strong> (.+)/.exec(app)![1]!.trim();
    const recording = readFileSync(new URL('platewren.json', dir), 'utf8');
    expect(recording).toContain(JSON.stringify(shown).slice(1, -1));
  });
});
