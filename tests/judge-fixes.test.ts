import { describe, expect, it } from 'vitest';
import { notShares, type ToolCallLog } from '../src/agents/auditor';
import { parseChallenges, parseSkepticOutput } from '../src/agents/skeptic';
import { describeCall } from '../src/pipeline/pipeline';
import { bottomUpMarket, shareSum } from '../src/tools/calculators';
import { hasAttribution } from '../src/audit/rules';
import { capVisual } from '../src/audit/severity';
import type { Finding } from '../src/schema/finding';
import { mapGeminiError } from '../src/engine/firebase';
import { EngineError } from '../src/engine/types';
import { DEFAULT_RETRY, withRetry } from '../src/orchestrator/retry';
import { ltvCacRatio, revenueMath, marketFunnel, unitEconomics } from '../src/tools/calculators';
import { parseWrittenChain } from '../src/verify/equation';
import { findConflicts } from '../src/verify/consistency';
import { locateTableCell, valueInText, verifyClaim } from '../src/verify/quote';
import type { VerifiedClaim } from '../src/schema/claim';
import type { Claim } from '../src/schema/claim';

const TABLE = 'Financials\n2025A 2026E 2027E 2028E\nRevenue $0.49M $1.4M $3.6M $7.9M\nGross margin 58% 62% 66% 70%\nRunway: 14 months';
const page = { page: 1, text: TABLE } as never;
const claim = (over: Partial<Claim>): Claim => ({ id: 'c', page: 1, quote: 'Revenue $1.4M', statement: 's', kind: 'revenue', metric: 'forecast_revenue', value: 1_400_000, unit: 'usd', period: '2026E', source: null, from: 'text', ...over });

describe('table cells quoted as row label + value', () => {
  it('accepts a cell in its own year column', () => {
    expect(verifyClaim(claim({}), [page]).status).toBe('fuzzy');
    expect(verifyClaim(claim({ quote: 'Gross margin 66%', value: 66, unit: 'percent', period: '2027E' }), [page]).status).toBe('fuzzy');
  });
  it('rejects the right figure under the wrong year, a figure from another cell, and a part of a label', () => {
    expect(verifyClaim(claim({ period: '2027E' }), [page]).status).toBe('rejected');
    expect(verifyClaim(claim({ value: 490_000 }), [page])).toMatchObject({ status: 'rejected', reason: 'value_not_in_quote' });
    expect(locateTableCell(page, 'margin 62%', '2026E')).toBeNull();
    expect(locateTableCell(page, 'Revenue $9.9M', '2026E')).toBeNull();
  });
});

describe('written chains', () => {
  it('reads count × share × price', () => {
    expect(parseWrittenChain('Pipeline: 3,200 farms\n× 18% conversion × $4,900 = $4.1M')?.factors.map((f) => f.kind)).toEqual(['count', 'percent', 'currency']);
  });
  it('leaves anything unclear alone', () => {
    expect(parseWrittenChain('2 plans for 3,200 farms × 18% × $4,900 = $4.1M')).toBeNull();
    expect(parseWrittenChain('214,000 × $2,220 = $575M')).toBeNull();
    expect(parseWrittenChain('ARR × 3x growth × 18% = $4M')).toBeNull();
    expect(parseWrittenChain('$14 × $20 × 3 = $840')).toBeNull();
  });
});

describe('unit economics in the deck’s own period', () => {
  it('uses yearly contract value and yearly churn as written', () => {
    const r = unitEconomics({ revenueAnnual: 4900, churnAnnual: 0.09, grossMargin: 0.71, cac: 6800, claimedLtv: 38_700, claimedLtvCac: 7.4, claimedPaybackMonths: 23 });
    expect(r.result.ltvCac).toBeCloseTo(5.68, 1);
    expect(r.explanation).toContain('9.0% annual churn it is 5.7×');
    // Only what disagrees gets a card: the 23-month payback holds.
    expect(r.implied.map((i) => i.key)).toEqual(['implied_churn_annual']);
    expect(r.implied[0]?.deckValue).toBe(0.09);
  });
  it('checks LTV ÷ CAC when there is nothing to rebuild LTV from', () => {
    expect(ltvCacRatio({ ltv: 38_700, cac: 6800, claimed: 7.4 }).verdict).toBe('inconsistent');
    expect(ltvCacRatio({ ltv: 38_700, cac: 6800, claimed: 5.7 }).implied).toEqual([]);
  });
});

describe('no card where nothing disagrees', () => {
  it('ARR against MRR is compared as ARR; an inverted funnel shows no share', () => {
    expect(revenueMath({ mrr: 142_000, arr: 2_100_000 }).implied[0]).toMatchObject({ value: 1_704_000, deckValue: 2_100_000 });
    expect(revenueMath({ mrr: 100, arr: 1200 }).implied).toEqual([]);
    expect(marketFunnel({ tam: 3.1e9, sam: 3.64e9, som: 36e6 }).implied).toEqual([]);
  });
});

describe('a rate limit with no wait named', () => {
  it('waits long enough to leave the minute, not a few seconds', async () => {
    const waits: number[] = [];
    let calls = 0;
    const out = await withRetry(
      async () => {
        if (calls++ < 3) throw new EngineError('rate_limit', '429');
        return 'ok';
      },
      DEFAULT_RETRY,
      { sleep: async (ms) => void waits.push(ms), random: () => 0 },
    );
    expect(out.value).toBe('ok');
    expect(waits).toEqual([15_000, 30_000, 30_000]);
  });
});

describe('an overloaded model answering 429', () => {
  it('counts as a server error, so the chain can move to another model', () => {
    const err = { message: '[429] Gemini Developer API is overloaded. Please try again later.', customErrorData: { status: 429, errorDetails: [{ reason: 'GEMINI_DEVELOPER_OVERLOADED' }] } };
    expect(mapGeminiError(err).kind).toBe('server');
    expect(mapGeminiError({ message: 'slow down', customErrorData: { status: 429 } }).kind).toBe('rate_limit');
  });
});

describe('numbers in a team bio', () => {
  const said = (id: string, page: number, kind: Claim['kind'], metric: string, value: number): VerifiedClaim => ({
    ...claim({ id, page, kind, metric, value, unit: 'count', period: null, quote: `${value}`, statement: 's' }),
    verification: { status: 'exact', page },
  });
  it('are not a second statement of the company’s own figure', () => {
    expect(findConflicts([said('a', 1, 'traction', 'customer_count', 768), said('b', 11, 'team', 'customer_count', 40)])).toEqual([]);
  });
  it('still compare team size, which the team slide does state', () => {
    const [c] = findConflicts([said('a', 2, 'traction', 'headcount', 12), said('b', 11, 'team', 'headcount', 19)]);
    expect(c?.explanation).toBe('Headcount is 12 on p.2 but 19 on p.11 (36.8% apart).');
  });
});

describe('the Skeptic’s challenges are gated by code', () => {
  const f = (id: string, over: Partial<Finding>): Finding => ({ id, category: 'cross_slide_conflict', severity: 'medium', origin: 'auditor', verdict: 'flag', title: 't', explanation: 'e', claimIds: [], pages: [1], working: [], implied: [], grounded: false, ...over });
  const findings = [f('F1', {}), f('F2', { origin: 'rules', category: 'runway', verdict: 'inconsistent', grounded: true, tool: 'runway' }), f('F3', { origin: 'hidden_text', category: 'hidden_text' })];
  const pages = [{ page: 1, text: 'GMV $17.3M run-rate\nNet revenue $318K a month' }] as never;
  const say = (finding_id: string, quote: string) => ({ finding_id, quote, reason: 'These two figures measure different things.' });
  it('accepts one that quotes the finding’s own slide and drops its question', () => {
    const out = parseSkepticOutput(JSON.stringify({ challenges: [say('F1', 'Net revenue $318K a month')], items: [{ finding_ids: ['F1'], question: 'Which figure is right here?', fix: 'Say which.', why: 'It matters.' }] }), findings, pages);
    expect(out.challenges.map((c) => c.findingId)).toEqual(['F1']);
    expect(out.questions).toEqual([]);
  });
  it('refuses to touch code-proven math or hidden text, and refuses words that are not on the slide', () => {
    const r = parseChallenges([say('F2', 'Net revenue $318K a month'), say('F3', 'Net revenue $318K a month'), say('F1', 'Source: a survey nobody printed'), say('F9', 'GMV $17.3M run-rate')], findings, pages);
    expect(r).toEqual({ challenges: [], refused: 4 });
  });
});

describe('a source printed on the slide', () => {
  it('is seen even when the Reader leaves it out', () => {
    expect(hasAttribution('SAM $575M\nRestaurant count: county business-license data, 2026')).toBe(true);
    expect(hasAttribution('SAM $3.64B\nAcreage: Plainsview Land Survey 2024')).toBe(true);
    expect(hasAttribution('Source: our own estimate')).toBe(true);
    expect(hasAttribution('TAM $4B\nOur data platform serves 2026 farms')).toBe(false);
  });
});

describe('findings built on numbers read off a picture', () => {
  it('are never HIGH or called proven', () => {
    const claims = [{ id: 'v', verification: { status: 'visual', page: 1 } }] as never;
    const [out] = capVisual([{ id: '', severity: 'high', grounded: true, origin: 'rules', claimIds: ['v'] } as never], claims);
    expect(out).toMatchObject({ severity: 'medium', grounded: false });
  });
});

describe('shares written in words', () => {
  it('match the percentage the model read', () => {
    expect(valueInText(25, 'percent', 'Only 1 in 4 parents could name a way')).toBe(true);
    expect(valueInText(33, 'percent', 'spend about a third of their week')).toBe(true);
    expect(valueInText(40, 'percent', 'Only 1 in 4 parents')).toBe(false);
  });
});

describe('calculator calls the model should not be believed on', () => {
  const call = (result: ReturnType<typeof shareSum>) => ({ id: 0, name: result.tool, args: {}, outcome: { ok: true as const, result } }) as ToolCallLog;
  it('ignores a "share sum" of things that are not shares, and keeps a real 105%', () => {
    expect(notShares(shareSum({ label: 'Quarterly revenue', parts: [0.53, 0.66, 0.83, 0.98] }))).toBe(true);
    expect(notShares(shareSum({ label: 'Use of funds', parts: [0.45, 0.3, 0.15, 0.15] }))).toBe(false);
  });
  it('does not call a 21% gap "consistent" in the log', () => {
    const r = bottomUpMarket({ customers: 214_000, price: 2220, perYear: 1, claimedMarket: 575_000_000 });
    expect(describeCall(call(r)).verdict).toBe('not flagged');
  });
});
