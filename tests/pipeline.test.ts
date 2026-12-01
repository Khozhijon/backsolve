import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { MockEngine, type MockReply } from '../src/engine/mock';
import { EngineError, type EngineRequest } from '../src/engine/types';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import type { Deck } from '../src/ingest/types';
import type { RunEvent } from '../src/orchestrator/runner';
import { auditDeck } from '../src/pipeline/pipeline';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

const load = async (slug: string): Promise<Deck> => {
  const bytes = new Uint8Array(readFileSync(new URL(`../fixtures/decks/${slug}/deck.pdf`, import.meta.url)));
  return (await readDeck(pdfjs as unknown as PdfJsLike, bytes, `${slug}.pdf`)).deck;
};

type C = [number, string, string, number, string, string | null];
// What a careful Reader returns for platewren (dev deck), in page order.
const PLATEWREN: C[] = [
  [1, '$2.1M ARR', 'arr', 2.1e6, 'usd', null],
  [7, 'MRR $142K', 'mrr', 142e3, 'usd', 'Oct 2026'],
  [7, '$118K', 'mrr', 118e3, 'usd', 'Jul 2026'],
  [7, '25% month-over-month growth', 'growth_mom', 25, 'percent', null],
  [8, '$185 / month', 'arpu_monthly', 185, 'usd', null],
  [8, '62%', 'gross_margin', 62, 'percent', null],
  [8, '2.5%', 'churn_monthly', 2.5, 'percent', null],
  [8, '$1,150', 'cac', 1150, 'usd', null],
  [8, '$7,400', 'ltv', 7400, 'usd', null],
  [8, '6.4x', 'ltv_cac', 6.4, 'multiple', null],
  [10, 'Cash on hand (Oct 31, 2026): $1.9M', 'cash', 1.9e6, 'usd', null],
  [10, 'Net burn: $210K / month', 'burn_monthly', 210e3, 'usd', null],
  [10, 'Runway: 14 months', 'runway_months', 14, 'months', null],
  [12, 'Product and engineering 45% ($1.8M)', 'use_of_funds_share', 45, 'percent', null],
  [12, 'Go-to-market 30% ($1.2M)', 'use_of_funds_share', 30, 'percent', null],
  [12, 'Advance capital reserve 15% ($600K)', 'use_of_funds_share', 15, 'percent', null],
  [12, 'G&A and compliance 15% ($600K)', 'use_of_funds_share', 15, 'percent', null],
  [3, 'Payouts in 4 days', 'payout_days', 3, 'count', null], // a hallucinated value: rejected by the verifier
];

const pagesOf = (req: EngineRequest) => [...JSON.stringify(req.contents).matchAll(/deck_page n=\\"(\d+)\\"/g)].map((m) => Number(m[1]));
const claimsFor = (table: C[], pages: number[]) =>
  table
    .filter(([p]) => pages.includes(p))
    .map(([page, quote, metric, value, unit, period]) => ({ page, quote, statement: quote, kind: 'other', metric, value, unit, period, source: null, from: 'text' }));

/** One mock model playing all three agents, answering by content like a real one. */
function scriptedModel(table: C[], opts: { auditorFails?: boolean } = {}) {
  return new MockEngine((req): MockReply => {
    if (req.agent === 'reader') return { json: { claims: claimsFor(table, pagesOf(req)) }, inputTokens: 1000, outputTokens: 300 };
    if (req.agent === 'auditor') {
      if (opts.auditorFails) return { error: new EngineError('quota', 'daily quota used up') };
      const hadTools = req.contents.some((t) => t.parts.some((p) => p.kind === 'functionResponse'));
      if (!hadTools) return { functionCalls: [{ name: 'growth_rate', args: { start: 118e3, end: 142e3, periods: 3, periodUnit: 'month', claimedRate: 0.25 } }] };
      return {
        functionCalls: [
          {
            name: 'submit_findings',
            args: { findings: [{ category: 'growth', title: 'Month-over-month growth does not match the MRR series', explanation: 'x', claim_ids: ['p7-c1', 'p7-c2', 'p7-c3'], tool_call_id: 0, verdict: 'inconsistent' }] },
          },
        ],
      };
    }
    if (req.agent === 'skeptic') {
      const ids = [...JSON.stringify(req.contents).matchAll(/\\"id\\":\\"(F\d+)\\"/g)].map((m) => m[1]!);
      return {
        json: {
          items: [
            ...ids.map((id) => ({ finding_ids: [id], question: `Can you walk us through the numbers behind ${id}?`, fix: `Correct the figures in ${id}.`, why: 'Inconsistent numbers erode trust.' })),
            { finding_ids: ['F99'], question: 'A question about nothing at all?', fix: 'Nothing to fix.', why: 'No reason.' },
          ],
        },
      };
    }
    return { error: new EngineError('bad_request', `unexpected agent ${req.agent}`) };
  });
}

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
    expect(hidden[0]).toMatchObject({ severity: 'high', pages: [9], id: 'F1' });
  });

  it('lessonmoor (clean deck): no findings means a clean card and no Skeptic call', async () => {
    const deck = await load('lessonmoor');
    const engine = scriptedModel([]);
    const { report, run } = await auditDeck(deck, engine, { asOfYear: 2026 });
    expect(report!.findings).toEqual([]);
    expect(report!.clean).toBe(true);
    expect(run.calls.some((c) => c.agent === 'skeptic')).toBe(false);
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
