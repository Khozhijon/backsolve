import { describe, expect, it } from 'vitest';
import { finaliseFindings, type ToolCallLog } from '../src/agents/auditor';
import { runRules } from '../src/audit/rules';
import { buildPageText } from '../src/ingest/layout';
import type { PageText } from '../src/ingest/types';
import { ClaimSchema, type Claim, type VerifiedClaim } from '../src/schema/claim';
import { callTool } from '../src/tools/registry';
import { normaliseClaim } from '../src/verify/normalise';
import { verifyClaim } from '../src/verify/quote';

/** A finding shown to a founder must almost never be wrong: figures code cannot tell are one thing stay silent. */

let k = 0;
const claim = (p: number, quote: string, metric: string, value: number, unit: Claim['unit'] = 'usd', over: Partial<Claim> = {}): Claim =>
  ClaimSchema.parse({ id: `p${p}-c${++k}`, page: p, quote, statement: quote, kind: 'other', metric, value, unit, period: null, source: 'x', from: 'text', ...over });
const vc = (p: number, quote: string, metric: string, value: number, unit: Claim['unit'] = 'usd', over: Partial<Claim> = {}): VerifiedClaim => ({
  ...claim(p, quote, metric, value, unit, over),
  verification: { status: 'exact', page: p },
});

const page = (n: number, ...lines: string[]): PageText =>
  buildPageText(
    n,
    lines.map((str, i) => ({ str, transform: [14, 0, 0, 14, 40, 500 - i * 30], width: str.length * 7, height: 14 })),
    { view: [0, 0, 960, 540] },
  );

const serious = (claims: VerifiedClaim[], pages: PageText[] = []) => runRules(claims, { asOfYear: 2026, pages }).findings.filter((f) => f.severity !== 'low');
const conflicts = (claims: VerifiedClaim[]) => serious(claims).filter((f) => f.category === 'cross_slide_conflict');

/** Verified against a built page, as the pipeline does it. */
const onPage = (slide: PageText, quote: string, metric: string, value: number, unit: Claim['unit'] = 'usd', over: Partial<Claim> = {}): VerifiedClaim => {
  const c = claim(slide.page, quote, metric, value, unit, over);
  const pages = Array.from({ length: slide.page }, (_, i) => (i + 1 === slide.page ? slide : page(i + 1, 'x')));
  return { ...c, verification: verifyClaim(c, pages) };
};
const money = (c: VerifiedClaim) => normaliseClaim(c)?.value;

describe('a table header scales the money values of its table', () => {
  const row = 'Revenue 4,120 5,300 7,900';
  it.each([
    ['($ in thousands)', 4_120_000],
    ['($000s)', 4_120_000],
    ['(£ thousands)', 4_120_000],
    ['($mm, except where noted)', 4_120_000_000],
    ['Figures in millions', 4_120_000_000],
    ['(in millions)', 4_120_000_000],
  ])('%s', (header, expected) => {
    const slide = page(3, `Plan ${header}`, 'FY24 FY25 FY26', row);
    expect(money(onPage(slide, row, 'revenue', 4120))).toBe(expected);
  });
  it('leaves a figure with its own scale alone', () => {
    const slide = page(3, '($ in thousands)', row, 'We closed $2.5M of sales');
    expect(money(onPage(slide, 'We closed $2.5M of sales', 'revenue', 2.5e6))).toBe(2.5e6);
  });
  it('leaves counts and shares alone', () => {
    const slide = page(3, '($ in thousands)', 'Bakeries 410 520 690');
    expect(money(onPage(slide, 'Bakeries 410 520 690', 'customer_count', 410, 'count'))).toBe(410);
  });
  it('says nothing about a bare amount it cannot place in the table', () => {
    const slide = page(3, 'Revenue ($MM)', '$14', '$29');
    expect(money(onPage(slide, '$14', 'revenue', 14))).toBeUndefined();
    const price = page(3, '($ in thousands)', 'Average price 45 49 55');
    expect(money(onPage(price, 'Average price 45 49 55', 'price_monthly', 45))).toBeUndefined();
  });
  it('does not take a sentence, or a header for counted things, for a money table', () => {
    const text = 'Grants of 4,000 and then 9,000 were won';
    const prose = page(3, '($ in thousands)', text);
    expect(money(onPage(prose, text, 'revenue', 4000))).toBeUndefined();
    const counted = page(3, 'Members (in thousands)', 'Revenue 4,120 5,300');
    expect(money(onPage(counted, 'Revenue 4,120 5,300', 'revenue', 4120))).toBe(4120);
  });
  it('does not call a table and its headline a hockey stick', () => {
    const table = page(3, '($ in thousands)', 'Revenue 4,120 5,300 7,900');
    const head = page(4, '$12M 2027E revenue');
    const claims = [
      onPage(table, 'Revenue 4,120 5,300 7,900', 'revenue', 4120, 'usd', { period: '2024' }),
      onPage(table, 'Revenue 4,120 5,300 7,900', 'revenue', 5300, 'usd', { period: '2025' }),
      onPage(table, 'Revenue 4,120 5,300 7,900', 'revenue', 7900, 'usd', { period: '2026E' }),
      onPage(head, '$12M 2027E revenue', 'forecast_revenue', 12e6, 'usd', { period: '2027E' }),
    ];
    expect(serious(claims)).toEqual([]);
  });
});

describe('a stated growth rate needs its own series', () => {
  const run = (claims: VerifiedClaim[], args: Record<string, unknown>) => {
    const log: ToolCallLog[] = [{ id: 0, name: 'growth_rate', args, outcome: callTool('growth_rate', args) }];
    const submitted = { category: 'growth', title: 't', explanation: 'e', claim_ids: claims.map((c) => c.id), tool_call_id: 0, verdict: 'inconsistent' };
    return finaliseFindings([submitted], { claims, rules: { findings: [], passed: [], ambiguous: [], runs: [] } }, log).findings;
  };
  const args = { start: 2e6, end: 4e6, periods: 4, periodUnit: 'year', claimedRate: 0.6 };
  const rate = (quote: string, metric = 'growth_cagr') => vc(2, quote, metric, 60, 'percent');
  const series = (metric = 'revenue', from = '2020', to = '2024') => [
    vc(5, `${from} $2M`, metric, 2e6, 'usd', { period: from }),
    vc(5, `${to} $4M`, metric, 4e6, 'usd', { period: to }),
  ];
  it('is checked against the same metric at both end years', () => {
    expect(run([rate('Revenue CAGR 2020–2024: 60%'), ...series()], args)).toHaveLength(1);
    expect(run([rate('‘20 – ’24 CAGR: 60%', 'revenue_cagr'), ...series()], args)).toHaveLength(1);
    expect(run([rate('60% 2020-24 revenue CAGR'), ...series('forecast_revenue', '2020A', '2024E')], args)).toHaveLength(1);
  });
  it('is silent when the series does not reach both end years', () => {
    expect(run([rate('Revenue CAGR 2015–2024: 60%'), ...series()], args)).toEqual([]);
    expect(run([rate('Revenue CAGR 2020–2025: 60%'), ...series()], args)).toEqual([]);
  });
  it('is silent without a stated period', () => {
    expect(run([rate('(2024)60%+ Revenue CAGR'), ...series()], args)).toEqual([]);
    expect(run([rate('60% revenue CAGR'), ...series()], args)).toEqual([]);
  });
  it('is silent when the series is another metric, or the rate names none', () => {
    expect(run([rate('Members CAGR 2020–2024: 60%', 'customer_count_cagr'), ...series()], args)).toEqual([]);
    expect(run([rate('Revenue CAGR 2020–2024: 60%'), ...series('subscription_revenue')], args)).toEqual([]);
    expect(run([rate('CAGR 2020–2024: 60%'), ...series()], args)).toEqual([]);
  });
  it('is silent for a part of the measure, or a slide with two values for a year', () => {
    expect(run([rate('Europe revenue CAGR 2020–2024: 60%'), ...series()], args)).toEqual([]);
    const two = [...series(), vc(5, 'Total 2024 $5M', 'revenue', 5e6, 'usd', { period: '2024' })];
    const log: ToolCallLog[] = [{ id: 0, name: 'growth_rate', args, outcome: callTool('growth_rate', args) }];
    const r = rate('Revenue CAGR 2020–2024: 60%');
    const submitted = { category: 'growth', title: 't', explanation: 'e', claim_ids: [r.id, two[0]!.id, two[1]!.id], tool_call_id: 0, verdict: 'inconsistent' };
    expect(finaliseFindings([submitted], { claims: [r, ...two], rules: { findings: [], passed: [], ambiguous: [], runs: [] } }, log).findings).toEqual([]);
  });
  it('checks a table series with its header scale', () => {
    const slide = page(5, '($ in thousands)', 'Revenue 2,000 4,000');
    const table = [
      onPage(slide, 'Revenue 2,000 4,000', 'revenue', 2000, 'usd', { period: '2020' }),
      onPage(slide, 'Revenue 2,000 4,000', 'revenue', 4000, 'usd', { period: '2024' }),
    ];
    const out = run([rate('Revenue CAGR 2020–2024: 60%'), ...table], { ...args, start: 2000, end: 4000 });
    expect(out).toHaveLength(1);
    expect(out[0]!.explanation).toMatch(/from 2M to 4M/);
  });
});

describe('a projection is one metric on one slide', () => {
  const year = (p: number, y: number, v: number, quote = `${y}E $${v}M`) => vc(p, quote, 'forecast_revenue', v * 1e6, 'usd', { period: `${y}E` });
  it('still flags a real leap', () => {
    expect(serious([year(9, 2026, 1), year(9, 2027, 2), year(9, 2028, 9)])).toHaveLength(1);
  });
  it('does not stitch figures from several slides', () => {
    expect(serious([year(2, 2026, 1), year(4, 2027, 2), year(9, 2028, 9)])).toEqual([]);
  });
  it('leaves out increments and acquired or cumulative amounts', () => {
    for (const words of ['Incremental revenue', 'Acquired revenue', 'Cumulative revenue']) {
      expect(serious([year(9, 2026, 1, `${words} 2026E $1M`), year(9, 2027, 2), year(9, 2028, 9)])).toEqual([]);
    }
  });
  it('leaves out a slide with two values for a year, and years with gaps', () => {
    expect(serious([year(9, 2026, 1), year(9, 2027, 2), year(9, 2028, 9), year(9, 2028, 5)]).filter((f) => f.category === 'projection_aggressive')).toEqual([]);
    expect(serious([year(9, 2026, 1), year(9, 2027, 2), year(9, 2031, 9)])).toEqual([]);
  });
});

describe('growth rates and targets conflict only for the same stated period and scope', () => {
  const rate = (p: number, quote: string, v: number) => vc(p, quote, 'growth_yoy', v, 'percent');
  it('is silent for bare or differently dated rates', () => {
    expect(conflicts([rate(2, '+12%', 12), rate(7, '+48%', 48)])).toEqual([]);
    expect(conflicts([rate(2, '12% revenue growth', 12), rate(7, '48% revenue growth', 48)])).toEqual([]);
    expect(conflicts([rate(2, 'revenue growth 2024: 12%', 12), rate(7, 'revenue growth 2025: 48%', 48)])).toEqual([]);
    expect(conflicts([rate(2, 'revenue CAGR 2021-24: 12%', 12), rate(7, 'revenue CAGR 2021-26: 48%', 48)])).toEqual([]);
  });
  it('is silent for different scopes', () => {
    expect(conflicts([rate(2, 'member growth in 2025: 12%', 12), rate(7, 'revenue growth in 2025: 48%', 48)])).toEqual([]);
  });
  it('speaks when period and scope are the same', () => {
    expect(conflicts([rate(2, 'revenue growth in 2025: 12%', 12), rate(7, '2025 revenue growth of 48%', 48)])).toHaveLength(1);
  });
  it('is silent for targets without a period', () => {
    expect(conflicts([vc(2, 'Revenue target $40M', 'target_revenue', 40e6), vc(7, 'Revenue target $90M', 'target_revenue', 90e6)])).toEqual([]);
  });
});

describe('very large gaps, history and past raises', () => {
  it('says nothing about counts or amounts more than 20x apart', () => {
    expect(conflicts([vc(2, '900,000 members', 'customer_count', 900_000, 'count'), vc(4, '4,000 members', 'customer_count', 4000, 'count')])).toEqual([]);
    expect(conflicts([vc(2, 'ARR $90M', 'arr', 90e6), vc(4, 'ARR $1M', 'arr', 1e6)])).toEqual([]);
  });
  it('does not set a milestone against the current figure', () => {
    const now = vc(2, '9,000 members today', 'customer_count', 9000, 'count');
    expect(conflicts([vc(4, 'We started with 800 members', 'customer_count', 800, 'count'), now])).toEqual([]);
    expect(conflicts([vc(4, '800 members at launch', 'customer_count', 800, 'count'), now])).toEqual([]);
  });
  it('compares raise amounts only between two statements of the current ask', () => {
    const ask = vc(9, 'We are raising $6M', 'raise_amount', 6e6);
    expect(conflicts([vc(2, 'Backers pledged $1M in a day', 'raise_amount', 1e6), ask])).toEqual([]);
    expect(conflicts([vc(2, 'We just raised $2M', 'raise_amount', 2e6), ask])).toEqual([]);
    expect(conflicts([vc(2, '$2M', 'raise_amount', 2e6), ask])).toEqual([]);
    expect(conflicts([vc(2, 'Raising $4M', 'raise_amount', 4e6), ask])).toHaveLength(1);
  });
  it('does not set the Auditor’s judgement against these rules either', () => {
    const judged = (claims: VerifiedClaim[]) =>
      finaliseFindings(
        [{ category: 'cross_slide_conflict', title: 't', explanation: 'e', claim_ids: claims.map((c) => c.id), tool_call_id: null, verdict: 'flag' }],
        { claims, rules: { findings: [], passed: [], ambiguous: [], runs: [] } },
        [],
      ).findings;
    expect(judged([vc(2, 'Backers pledged $1M', 'raise_amount', 1e6), vc(9, 'We are raising $6M', 'raise_amount', 6e6)])).toEqual([]);
    expect(judged([vc(2, '+12%', 'growth_yoy', 12, 'percent'), vc(9, '+48%', 'growth_yoy', 48, 'percent')])).toEqual([]);
    expect(judged([vc(2, '900,000 members', 'member_count', 900_000, 'count'), vc(9, '4,000 members', 'member_count', 4000, 'count')])).toEqual([]);
    expect(judged([vc(2, 'one probe covers 40 acres', 'acres_per_probe', 40, 'count'), vc(9, 'one probe per 90 acres', 'acres_per_probe', 90, 'count')])).toHaveLength(1);
  });
});
