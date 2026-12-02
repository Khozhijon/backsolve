import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PLATEWREN, scriptedModel } from '../src/dev/scripted';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import { ABLATION, auditDeck } from '../src/pipeline/pipeline';
import { MockEngine } from '../src/engine/mock';
import { noLiveEngine, RecordingEngine } from '../src/engine/recording';
import type { EngineRequest } from '../src/engine/types';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

const req = (text: string): EngineRequest => ({ agent: 'reader', system: 'S', contents: [{ role: 'user', parts: [{ kind: 'text', text }] }] });

describe('RecordingEngine', () => {
  it('sends a new request live once, records it, and answers the same request from the record', async () => {
    const inner = MockEngine.scripted([{ text: 'one', inputTokens: 5, outputTokens: 2 }, { text: 'two' }], { model: 'm' });
    const seen: string[] = [];
    const eng = new RecordingEngine(inner, {}, (k) => void seen.push(k));
    const a = await eng.generate(req('a'));
    const a2 = await eng.generate(req('a'));
    const b = await eng.generate(req('b'));
    expect([a.text, a2.text, b.text]).toEqual(['one', 'one', 'two']);
    expect(a2.usage).toEqual({ inputTokens: 5, outputTokens: 2 });
    expect(inner.calls).toHaveLength(2);
    expect(eng.live).toBe(2);
    expect(eng.replayed).toBe(1);
    expect(seen).toHaveLength(2);
  });

  it('answers from a preloaded record without touching the inner engine', async () => {
    const first = new RecordingEngine(MockEngine.scripted([{ text: 'x' }]));
    await first.generate(req('a'));
    const inner = MockEngine.scripted([]);
    const again = new RecordingEngine(inner, first.recording);
    expect((await again.generate(req('a'))).text).toBe('x');
    expect(inner.calls).toHaveLength(0);
  });

  it('does not record a failed call, and a strict replay refuses an unrecorded request', async () => {
    const eng = new RecordingEngine(MockEngine.scripted([]));
    await expect(eng.generate(req('a'))).rejects.toMatchObject({ kind: 'bad_request' });
    expect(Object.keys(eng.recording)).toHaveLength(0);
    const strict = new RecordingEngine(noLiveEngine('firebase', 'm'), {});
    await expect(strict.generate(req('a'))).rejects.toMatchObject({ kind: 'bad_request' });
  });

  it('hands out copies, so a caller cannot change the record', async () => {
    const eng = new RecordingEngine(MockEngine.scripted([{ text: 'x' }]));
    const a = await eng.generate(req('a'));
    a.text = 'changed';
    expect((await eng.generate(req('a'))).text).toBe('x');
  });
});

describe('ablation by replay', () => {
  it('the smaller configs replay the full run with no live call and the same Reader and Auditor results', async () => {
    const bytes = new Uint8Array(readFileSync(new URL('../fixtures/decks/platewren/deck.pdf', import.meta.url)));
    const { deck } = await readDeck(pdfjs as unknown as PdfJsLike, bytes, 'platewren.pdf');
    const inner = scriptedModel(PLATEWREN);
    const recorder = new RecordingEngine(inner);
    const full = await auditDeck(deck, recorder, { asOfYear: 2026, ...ABLATION.full });
    expect(full.run.status).toBe('done');
    const liveCalls = recorder.live;
    expect(liveCalls).toBe(full.run.totals.calls);

    const replay = new RecordingEngine(noLiveEngine('mock', 'mock-1'), recorder.recording);
    const auditor = await auditDeck(deck, replay, { asOfYear: 2026, ...ABLATION.auditor });
    const reader = await auditDeck(deck, replay, { asOfYear: 2026, ...ABLATION.reader });
    const rules = await auditDeck(deck, replay, { asOfYear: 2026, ...ABLATION.rules });
    for (const r of [auditor, reader, rules]) expect(r.run.status).toBe('done');
    expect(replay.live).toBe(0);
    // Nested configs: each adds one agent, so the call counts grow and nothing is asked twice.
    expect([rules.run.totals.calls, reader.run.totals.calls, auditor.run.totals.calls, full.run.totals.calls]).toEqual([0, 3, 5, 6]);
    // The Skeptic does not change what is found, only what is asked.
    expect(auditor.report!.findings.map((f) => f.title)).toEqual(full.report!.findings.map((f) => f.title));
  });
});
