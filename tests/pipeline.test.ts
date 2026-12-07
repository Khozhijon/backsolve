import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import type { Deck } from '../src/ingest/types';
import type { RunEvent } from '../src/orchestrator/runner';
import { auditDeck } from '../src/pipeline/pipeline';
import { LESSONMOOR, PLATEWREN, scriptedModel } from '../src/dev/scripted';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

const load = async (slug: string): Promise<Deck> => {
  const bytes = new Uint8Array(readFileSync(new URL(`../fixtures/decks/${slug}/deck.pdf`, import.meta.url)));
  return (await readDeck(pdfjs as unknown as PdfJsLike, bytes, `${slug}.pdf`)).deck;
};

describe('auditDeck end to end (mock engine, real dev PDFs)', () => {
  it('platewren: planted errors come out HIGH, the hallucination is rejected, questions are grounded', async () => {
    const deck = await load('platewren');
    const events: RunEvent[] = [];
    const engine = scriptedModel(PLATEWREN);
    const { report, run } = await auditDeck(deck, engine, { asOfYear: 2026 }, { onEvent: (e) => events.push(e) });

    expect(run.status).toBe('done');
    expect(report).toBeDefined();
    const r = report!;
    // 12 pages → 3 Reader calls; Auditor 2 rounds; Skeptic 1.
    expect(run.calls.map((c) => c.agent)).toEqual(['reader', 'reader', 'reader', 'auditor', 'auditor', 'skeptic']);
    const high = r.findings.filter((f) => f.severity === 'high').map((f) => f.tool ?? f.category);
    expect(high).toEqual(expect.arrayContaining(['revenue_math', 'unit_economics', 'runway', 'share_sum', 'growth_rate']));
    expect(r.findings.map((f) => f.id)).toEqual(r.findings.map((_, i) => `F${i + 1}`));
    expect(r.rejected.map((c) => c.verification.reason)).toEqual(['quote_not_on_page']);
    expect(r.questions.length).toBe(r.findings.length); // F99 dropped by the grounding guard
    expect(r.questions.every((q) => q.findingIds.every((id) => r.findings.some((f) => f.id === id)))).toBe(true);
    expect(r.clean).toBe(false);
    expect(r.coverage.total).toBeGreaterThan(r.coverage.read);
    expect(r.model).toBe('mock-1');
    // Findings streamed before the report.
    expect(events.some((e) => e.type === 'partial')).toBe(true);
  });

  it('siltbeacon: the hidden instruction is a HIGH finding even if the model reads nothing', async () => {
    const deck = await load('siltbeacon');
    const { report } = await auditDeck(deck, scriptedModel([]), { asOfYear: 2026 });
    const hidden = report!.findings.filter((f) => f.category === 'hidden_text');
    expect(hidden).toHaveLength(1);
    expect(hidden[0]).toMatchObject({ severity: 'high', pages: [9] });
    // Code alone also catches the pipeline sum the slide writes out wrong (3,200 × 18% × $4,900 is $2.8M, not $4.1M).
    expect(report!.findings.find((f) => f.tool === 'written_product')).toMatchObject({ pages: [5], severity: 'high' });
  });

  it('lessonmoor (clean deck): its traps raise no finding, so a clean card and no Skeptic call', async () => {
    const deck = await load('lessonmoor');
    const engine = scriptedModel(LESSONMOOR, { auditorFinds: false });
    const { report, run } = await auditDeck(deck, engine, { asOfYear: 2026 });
    expect(report!.rejected).toEqual([]);
    expect(report!.findings).toEqual([]);
    expect(report!.passed.length).toBeGreaterThanOrEqual(3); // ARR/MRR, unit economics, runway, use of funds
    expect(report!.clean).toBe(true);
    expect(run.calls.some((c) => c.agent === 'skeptic')).toBe(false);
  });

  it('no clean card when the Reader returns nothing usable', async () => {
    const deck = await load('lessonmoor');
    const empty = await auditDeck(deck, scriptedModel([], { auditorFinds: false }), { asOfYear: 2026 });
    expect(empty.report!.findings).toEqual([]);
    expect(empty.report!.clean).toBe(false);
    expect(empty.report!.notChecked.join(' ')).toMatch(/no figures that could be found/);
    // Quotes from another deck: all rejected, still no clean card.
    const wrong = await auditDeck(deck, scriptedModel(PLATEWREN, { auditorFinds: false }), { asOfYear: 2026 });
    expect(wrong.report!.clean).toBe(false);
  });

  it('a failed Auditor still yields the code-proven findings and says what was not checked', async () => {
    const deck = await load('platewren');
    const { report, run } = await auditDeck(deck, scriptedModel(PLATEWREN, { auditorFails: true }), { asOfYear: 2026 });
    expect(run.status).toBe('partial');
    expect(run.steps.auditor?.status).toBe('failed');
    expect(report!.findings.some((f) => f.tool === 'runway' && f.severity === 'high')).toBe(true);
    expect(report!.findings.some((f) => f.tool === 'growth_rate')).toBe(false);
    expect(report!.notChecked.join(' ')).toMatch(/Auditor did not finish/);
  });

  it('ablation switches turn agents off without breaking the report', async () => {
    const deck = await load('platewren');
    const { report, run } = await auditDeck(deck, scriptedModel(PLATEWREN), { asOfYear: 2026, auditor: false, skeptic: false });
    expect(run.calls.map((c) => c.agent)).toEqual(['reader', 'reader', 'reader']);
    expect(report!.questions).toEqual([]);
    expect(report!.findings.length).toBeGreaterThan(0);
  });
});
