import { MockEngine, type MockReply, type MockResponder } from '../engine/mock';
import { EngineError, type EngineRequest } from '../engine/types';

/**
 * DEV ONLY. A scripted stand-in for the model on the platewren dev deck: the
 * replies are written by hand, not produced by a model. Used by the tests and,
 * in `npm run dev` only, by the UI while live Gemini is not connected. The
 * production bundle never imports this file.
 */

export type C = [number, string, string, number, string, string | null];
// What a careful Reader returns for platewren (dev deck), in page order.
export const PLATEWREN: C[] = [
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

// What a careful Reader returns for lessonmoor (the clean dev deck), including its traps:
// a net-revenue run-rate next to monthly revenue, LTV with margin, a 100% use of funds.
export const LESSONMOOR: C[] = [
  [7, 'Monthly net revenue (22%) $156K $318K', 'mrr', 318e3, 'usd', 'Oct 2026'],
  [7, 'Net revenue run-rate: $3.8M (Oct 2026 × 12)', 'arr', 3.8e6, 'usd', 'Oct 2026'],
  [8, 'Net revenue per active student / month $33.79', 'arpu_monthly', 33.79, 'usd', null],
  [8, 'Contribution margin 70%', 'gross_margin', 70, 'percent', null],
  [8, 'Monthly student churn 6.0%', 'churn_monthly', 6, 'percent', null],
  [8, 'LTV $394', 'ltv', 394, 'usd', null],
  [8, 'CAC (blended) $92', 'cac', 92, 'usd', null],
  [8, 'LTV:CAC 4.3x', 'ltv_cac', 4.3, 'multiple', null],
  [10, 'Cash (Oct 31, 2026): $3.4M', 'cash', 3.4e6, 'usd', null],
  [10, 'Net burn: $170K / month', 'burn_monthly', 170e3, 'usd', null],
  [10, 'Runway: 20 months', 'runway_months', 20, 'months', null],
  [12, 'Product and AI tooling 35% $2.1M', 'use_of_funds_share', 35, 'percent', null],
  [12, 'Tutor supply and quality 30% $1.8M', 'use_of_funds_share', 30, 'percent', null],
  [12, 'Growth marketing 25% $1.5M', 'use_of_funds_share', 25, 'percent', null],
  [12, 'G&A 10% $0.6M', 'use_of_funds_share', 10, 'percent', null],
];

const pagesOf = (req: EngineRequest) => [...JSON.stringify(req.contents).matchAll(/deck_page n=\\"(\d+)\\"/g)].map((m) => Number(m[1]));
const claimsFor = (table: C[], pages: number[]) =>
  table
    .filter(([p]) => pages.includes(p))
    .map(([page, quote, metric, value, unit, period]) => ({ page, quote, statement: quote, kind: 'other', metric, value, unit, period, source: null, from: 'text' }));

/** One mock model playing all three agents, answering by content like a real one. */
export function scriptedModel(table: C[], opts: { auditorFails?: boolean; auditorFinds?: boolean } = {}) {
  return new MockEngine(scriptedResponder(table, opts));
}

function scriptedResponder(table: C[], opts: { auditorFails?: boolean; auditorFinds?: boolean } = {}): MockResponder {
  return (req): MockReply => {
    if (req.agent === 'reader') return { json: { claims: claimsFor(table, pagesOf(req)) }, inputTokens: 1000, outputTokens: 300 };
    if (req.agent === 'auditor') {
      if (opts.auditorFails) return { error: new EngineError('quota', 'daily quota used up') };
      if (opts.auditorFinds === false) return { functionCalls: [{ name: 'submit_findings', args: { findings: [] } }] };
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
  };
}

/**
 * For the dev UI: picks the platewren or lessonmoor script from the deck's
 * footer text on the first Reader call; any other deck gets no claims.
 */
export function scriptedDemo() {
  let responder: MockResponder | null = null;
  return new MockEngine((req, i) => {
    if (responder === null) {
      const text = JSON.stringify(req.contents);
      const table = /Platewren/i.test(text) ? PLATEWREN : /Lessonmoor/i.test(text) ? LESSONMOOR : [];
      responder = scriptedResponder(table, { auditorFinds: table === PLATEWREN });
    }
    return responder(req, i);
  }, { model: 'scripted-dev-only' }); // the CI leak check looks for this name in the production bundle
}
