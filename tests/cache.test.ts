import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { cacheKey, MemoryStore, ReportCache, type CachedAudit, type CacheKeyParts } from '../src/cache/report-cache';
import { MockEngine } from '../src/engine/mock';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import { auditDeck } from '../src/pipeline/pipeline';
import { PIPELINE_VERSION } from '../src/version';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

async function realAudit() {
  const bytes = new Uint8Array(readFileSync(new URL('../fixtures/decks/lessonmoor/deck.pdf', import.meta.url)));
  const { deck } = await readDeck(pdfjs as unknown as PdfJsLike, bytes, 'lessonmoor.pdf');
  const engine = new MockEngine((req) =>
    req.agent === 'reader' ? { json: { claims: [] } } : { functionCalls: [{ name: 'submit_findings', args: { findings: [] } }] },
  );
  const { report, run } = await auditDeck(deck, engine, { asOfYear: 2026 });
  const parts: CacheKeyParts = { sha256: deck.sha256, engine: engine.id, model: engine.model, pipelineVersion: PIPELINE_VERSION, opts: { asOfYear: 2026 } };
  return { report: report!, run, parts };
}

describe('report cache', () => {
  it('stores a finished audit and returns it for the same deck, engine, model, version and options', async () => {
    const { report, run, parts } = await realAudit();
    const cache = new ReportCache(new MemoryStore<CachedAudit>());
    expect(await cache.put(parts, report, run)).toBe(true); // also proves the report survives structuredClone
    const hit = await cache.get(parts);
    expect(hit?.report).toEqual(report);
    expect(hit?.deckName).toBe('lessonmoor.pdf');
    expect(await cache.get({ ...parts, opts: { asOfYear: 2026, auditor: false } })).toBeUndefined();
    expect(await cache.get({ ...parts, model: 'other-model' })).toBeUndefined();
    expect(await cache.get({ ...parts, pipelineVersion: '9.9.9' })).toBeUndefined();
  });

  it('ignores page images in the key and never stores partial runs', async () => {
    const { report, run, parts } = await realAudit();
    expect(cacheKey({ ...parts, opts: { ...parts.opts, images: new Map([[1, 'b64']]) } })).toBe(cacheKey(parts));
    const cache = new ReportCache(new MemoryStore<CachedAudit>());
    expect(await cache.put(parts, report, { ...run, status: 'partial' })).toBe(false);
    expect(await cache.get(parts)).toBeUndefined();
  });

  it('keeps only the newest entries', async () => {
    const { report, run, parts } = await realAudit();
    let t = 0;
    const cache = new ReportCache(new MemoryStore<CachedAudit>(), () => ++t, 3);
    for (let i = 0; i < 5; i++) await cache.put({ ...parts, sha256: `deck${i}` }, report, run);
    const recent = await cache.recent();
    expect(recent.map((e) => e.key.split('|')[0])).toEqual(['deck4', 'deck3', 'deck2']);
  });

  it('a broken store never blocks an audit', async () => {
    const broken = { get: () => Promise.reject(new Error('x')), put: () => Promise.reject(new Error('x')), delete: () => Promise.reject(new Error('x')), values: () => Promise.reject(new Error('x')) };
    const { report, run, parts } = await realAudit();
    const cache = new ReportCache(broken);
    expect(await cache.get(parts)).toBeUndefined();
    expect(await cache.put(parts, report, run)).toBe(false);
    expect(await cache.recent()).toEqual([]);
  });
});
