import { describe, expect, it } from 'vitest';
import { runRules } from '../src/audit/rules';
import { buildPageText } from '../src/ingest/layout';
import type { PageText } from '../src/ingest/types';
import { ClaimSchema, type Claim, type VerifiedClaim } from '../src/schema/claim';
import { growthRate, shareSum, writtenProduct } from '../src/tools/calculators';
import { findConflicts } from '../src/verify/consistency';
import { parsePeriod } from '../src/verify/normalise';
import { verifyClaim } from '../src/verify/quote';

/** Ordinary, correct slides must not produce a "Serious" finding; real errors still must. */

let k = 0;
const vc = (p: number, quote: string, metric: string, value: number, unit: Claim['unit'], over: Partial<Claim> = {}): VerifiedClaim => ({
  ...ClaimSchema.parse({ id: `r${++k}`, page: p, quote, statement: quote, kind: 'other', metric, value, unit, period: null, source: 'x', from: 'text', ...over }),
  verification: { status: 'exact', page: p },
});

const page = (n: number, ...lines: string[]): PageText =>
  buildPageText(
    n,
    lines.map((str, i) => ({ str, transform: [14, 0, 0, 14, 40, 500 - i * 30], width: str.length * 7, height: 14 })),
    { view: [0, 0, 960, 540] },
  );

const high = (claims: VerifiedClaim[], pages: PageText[] = []) => runRules(claims, { asOfYear: 2026, pages }).findings.filter((f) => f.severity === 'high');
const all = (claims: VerifiedClaim[], pages: PageText[] = []) => runRules(claims, { asOfYear: 2026, pages }).findings.filter((f) => f.severity !== 'low');

describe('month names are whole words', () => {
  it('does not read "margin", "market" or "decision" as a month', () => {
    for (const t of ['Gross margin 70% in 2026', 'Market size $4B', 'Each decision takes 2 days', 'A separate 5% fee', 'Users may save 4%', 'Novel approach, 3x faster']) {
      expect(parsePeriod(t)?.month, t).toBeUndefined();
    }
  });
  it('still reads real dates', () => {
    expect(parsePeriod('Oct 2026')?.month).toBe(10);
    expect(parsePeriod('March 2026')?.month).toBe(3);
    expect(parsePeriod('as of Sept 30, 2026')?.month).toBe(9);
    expect(parsePeriod('May')?.month).toBe(5);
    expect(parsePeriod('Jan-Jun 2026')?.year).toBe(2026);
  });
  it('compares "Market size $4B" with "TAM $9B"', () => {
    expect(findConflicts([vc(2, 'Market size $4B', 'tam', 4e9, 'usd'), vc(8, 'TAM $9B', 'tam', 9e9, 'usd')])).toHaveLength(1);
  });
  it('does not call a contribution margin and a gross margin, or a share of GMV, the same number', () => {
    expect(findConflicts([vc(4, 'Net revenue is 22% of GMV.', 'gross_margin', 22, 'percent'), vc(8, 'Contribution margin 70%', 'gross_margin', 70, 'percent')])).toEqual([]);
    expect(findConflicts([vc(4, 'Gross margin 60%', 'gross_margin', 60, 'percent'), vc(8, 'Contribution margin 40%', 'gross_margin', 40, 'percent')])).toEqual([]);
  });
});

describe('a quote must stand on the slide as written', () => {
  const check = (slide: string, quote: string, value: number, unit: Claim['unit'] = 'usd') =>
    verifyClaim(ClaimSchema.parse({ id: 'q', page: 1, quote, statement: quote, kind: 'other', metric: 'x', value, unit, period: null, source: null, from: 'text' }), [page(1, slide, 'Ordinary words around it so that the page is read as text and not as a picture')]).status;

  it('does not match inside a longer number or word', () => {
    expect(check('14% monthly churn', '4% monthly churn', 4, 'percent')).toBe('rejected');
    expect(check('12,000 farms signed', '2,000 farms', 2000, 'count')).toBe('rejected');
    expect(check('SAM $575M today', 'SAM $575', 575)).toBe('rejected');
  });
  it('does not accept swapped figures or a dropped "not"', () => {
    expect(check('TAM $2B and SAM $575M today', 'TAM $575M and SAM $2B today', 575e6)).toBe('rejected');
    expect(check('We are not yet at $2M ARR', 'now at $2M ARR', 2e6)).toBe('rejected');
    expect(check('We are not yet at $2M ARR', 'at $2M ARR', 2e6)).toBe('rejected');
    expect(check('Our market TAM is $4.2B worldwide today', 'Our market SAM is $4.2B worldwide today', 4.2e9)).toBe('rejected');
  });
  it('still accepts ordinary quotes', () => {
    expect(check('SAM $575M.', 'SAM $575M', 575e6)).toBe('exact');
    expect(check('214,000¹ restaurants', '214,000', 214_000, 'count')).toBe('exact');
    expect(check('No setup fee. $185 per month', '$185 per month', 185)).toBe('exact');
    expect(check('Monthly churn 4% across 140 customers', 'Monthly churn of 4% across 140 customers', 4, 'percent')).toBe('fuzzy');
  });
});

describe('a written "× 12" is applied once', () => {
  it('flags 214,000 × $185 × 12 = $5.7B', () => {
    const slide = page(2, '214,000 restaurants × $185 × 12 months = $5.7B');
    expect(high([], [slide]).map((f) => f.tool)).toEqual(['written_product']);
    expect(writtenProduct({ factors: [{ value: 214_000, kind: 'count' }, { value: 185, kind: 'currency' }, { value: 12, kind: 'count' }], claimed: 5.7e9, monthly: true }).verdict).toBe('inconsistent');
  });
  it('still allows a monthly price totalled for a year', () => {
    expect(writtenProduct({ factors: [{ value: 1000, kind: 'count' }, { value: 10, kind: 'percent' }, { value: 50, kind: 'currency' }], claimed: 60_000, monthly: true }).verdict).toBe('consistent');
  });
});

describe('use of funds', () => {
  const share = (p: number, quote: string, value: number) => vc(p, quote, 'use_of_funds_share', value, 'percent');

  it('is not added up across a summary slide and the ask slide', () => {
    const claims = [share(2, 'Product 50%', 50), share(2, 'Sales 30%', 30), share(2, 'Operations 20%', 20), share(11, 'Product 50%', 50), share(11, 'Sales 30%', 30), share(11, 'Operations 20%', 20)];
    expect(all(claims)).toEqual([]);
  });
  it('leaves an "of which" line out of the sum', () => {
    const slide = page(11, 'Product 60% (of which AI 20%), Sales 40%');
    const claims = [share(11, 'Product 60%', 60), share(11, 'AI 20%', 20), share(11, 'Sales 40%', 40)];
    expect(all(claims, [slide])).toEqual([]);
  });
  it('allows thirds rounded to whole percents, not a real gap', () => {
    expect(shareSum({ label: 'Use', parts: [0.33, 0.33, 0.33] }).verdict).toBe('consistent');
    expect(shareSum({ label: 'Use', parts: [0.33, 0.33, 0.33] }).explanation).toMatch(/99/);
    expect(shareSum({ label: 'Use', parts: [0.45, 0.3, 0.15, 0.15] }).verdict).toBe('inconsistent');
    expect(shareSum({ label: 'Use', parts: [0.5, 0.48] }).verdict).toBe('inconsistent');
  });
  it('still flags a slide that does not add up', () => {
    expect(high([share(11, 'Product 50%', 50), share(11, 'Sales 30%', 30), share(11, 'Operations 30%', 30)])).toHaveLength(1);
  });
});

describe('runway and the raise', () => {
  const claims = (line: string, cash: number, burn: number, months: number, raise: number) => [
    vc(10, 'Cash $400K', 'cash', cash, 'usd'),
    vc(10, 'burn $80K', 'burn_monthly', burn, 'usd'),
    vc(12, line, 'runway_months', months, 'months'),
    vc(12, line, 'raise_amount', raise, 'usd'),
  ];

  it('is not Serious when the slide says the raise gives the months', () => {
    expect(all(claims('Raising $2M to give us 24 months of runway', 400e3, 80e3, 24, 2e6))).toEqual([]);
    expect(all(claims('This $4M round gives us 18 months of runway', 400e3, 210e3, 18, 4e6))).toEqual([]);
  });
  it('asks to check, not Serious, when even the raise does not cover it', () => {
    const out = all(claims('Raising $2M to give us 48 months of runway', 400e3, 80e3, 48, 2e6));
    expect(out.map((f) => f.severity)).toEqual(['medium']);
  });
  it('stays Serious for a plain runway figure', () => {
    expect(high([vc(10, 'Cash $400K', 'cash', 400e3, 'usd'), vc(10, 'burn $80K', 'burn_monthly', 80e3, 'usd'), vc(10, 'Runway: 14 months', 'runway_months', 14, 'months')])).toHaveLength(1);
  });
});

describe('ARR, MRR, LTV, customers and forecasts', () => {
  it('does not compare ARR and MRR of different dates', () => {
    expect(all([vc(1, 'ARR $1.0M at end of 2025', 'arr', 1e6, 'usd', { period: 'end of 2025' }), vc(7, 'MRR $142K', 'mrr', 142e3, 'usd', { period: 'Oct 2026' })])).toEqual([]);
  });
  it('does not compare contracted ARR with MRR', () => {
    expect(all([vc(1, 'Contracted ARR $1.5M (includes not yet live)', 'arr', 1.5e6, 'usd'), vc(7, 'MRR $90K', 'mrr', 90e3, 'usd')])).toEqual([]);
    const slide = page(1, 'Contracted ARR', '$1.5M');
    expect(all([vc(1, '$1.5M', 'arr', 1.5e6, 'usd', { statement: 'ARR is $1.5M' }), vc(7, 'MRR $90K', 'mrr', 90e3, 'usd')], [slide])).toEqual([]);
  });
  it('accepts a capped LTV below the uncapped formula', () => {
    const claims = [
      vc(8, 'ARPU $100 / month', 'arpu_monthly', 100, 'usd'),
      vc(8, 'churn 2%', 'churn_monthly', 2, 'percent'),
      vc(8, 'CAC $600', 'cac', 600, 'usd'),
      vc(8, '3-year LTV (capped) $2,880', 'ltv', 2880, 'usd'),
      vc(8, 'LTV:CAC 4.8x', 'ltv_cac', 4.8, 'multiple'),
    ];
    expect(all(claims)).toEqual([]);
  });
  it('does not compare all customers with paying customers', () => {
    expect(findConflicts([vc(3, '1,200 customers, free and paid', 'customer_count', 1200, 'count'), vc(7, '300 paying customers', 'paying_customers', 300, 'count')])).toEqual([]);
    expect(findConflicts([vc(3, '1,200 customers', 'customer_count', 1200, 'count'), vc(7, '300 paying customers', 'customer_count', 300, 'count')])).toEqual([]);
    expect(findConflicts([vc(3, '500 paying customers', 'paying_customers', 500, 'count'), vc(7, '300 paying customers', 'paying_customers', 300, 'count')])).toHaveLength(1);
  });
  it('does not read a quarterly actual before annual forecasts as a hockey stick', () => {
    const claims = [
      vc(10, 'Q1 2025 revenue $60K', 'revenue', 60e3, 'usd', { period: 'Q1 2025' }),
      vc(10, '2026 $900K', 'forecast_revenue', 900e3, 'usd', { period: '2026E' }),
      vc(10, '2027 $2.2M', 'forecast_revenue', 2.2e6, 'usd', { period: '2027E' }),
      vc(10, '2028 $4M', 'forecast_revenue', 4e6, 'usd', { period: '2028E' }),
    ];
    expect(all(claims)).toEqual([]);
  });
  it('does not compare quarterly revenue with annual revenue', () => {
    expect(findConflicts([vc(3, 'Quarterly revenue $60K', 'revenue', 60e3, 'usd'), vc(7, 'Annual revenue $300K', 'revenue', 300e3, 'usd')])).toEqual([]);
  });
  it('compares use-of-funds lines only with the same line', () => {
    expect(findConflicts([vc(2, 'Product 50%', 'use_of_funds_share', 50, 'percent'), vc(11, 'Sales 30%', 'use_of_funds_share', 30, 'percent')])).toEqual([]);
    expect(findConflicts([vc(2, 'Product 50%', 'use_of_funds_share', 50, 'percent'), vc(11, 'Product and engineering 40%', 'use_of_funds_share', 40, 'percent')])).toHaveLength(1);
  });
});

describe('growth tolerance and unit economics', () => {
  it('asks to check a monthly rate that compounds well past the series', () => {
    const r = growthRate({ start: 100, end: 100 * 1.081 ** 12, periods: 12, periodUnit: 'month', claimedRate: 0.1 });
    expect(r.verdict).toBe('aggressive');
    expect(growthRate({ start: 100, end: 100 * 1.077 ** 12, periods: 12, periodUnit: 'month', claimedRate: 0.08 }).verdict).toBe('consistent');
  });
  it('says when a customer costs more than they return', () => {
    const claims = [vc(8, 'ARPU $100 / month', 'arpu_monthly', 100, 'usd'), vc(8, 'churn 8%', 'churn_monthly', 8, 'percent'), vc(8, 'margin 40%', 'gross_margin', 40, 'percent'), vc(8, 'CAC $2,400', 'cac', 2400, 'usd')];
    const out = all(claims);
    expect(out.map((f) => [f.tool, f.severity])).toEqual([['unit_economics', 'medium']]);
  });
});
