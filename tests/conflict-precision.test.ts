import { describe, expect, it } from 'vitest';
import { runRules } from '../src/audit/rules';
import { buildPageText } from '../src/ingest/layout';
import type { PageText } from '../src/ingest/types';
import { ClaimSchema, type Claim, type VerifiedClaim } from '../src/schema/claim';
import { normaliseClaim } from '../src/verify/normalise';

/** Figures of different things under one label must not become "Serious" findings; real disagreements still must. */

let k = 0;
const vc = (p: number, quote: string, metric: string, value: number, unit: Claim['unit'] = 'usd', over: Partial<Claim> = {}): VerifiedClaim => ({
  ...ClaimSchema.parse({ id: `p${++k}`, page: p, quote, statement: quote, kind: 'other', metric, value, unit, period: null, source: 'x', from: 'text', ...over }),
  verification: { status: 'exact', page: p },
});

const page = (n: number, ...lines: string[]): PageText =>
  buildPageText(
    n,
    lines.map((str, i) => ({ str, transform: [14, 0, 0, 14, 40, 500 - i * 30], width: str.length * 7, height: 14 })),
    { view: [0, 0, 960, 540] },
  );

const findings = (claims: VerifiedClaim[], pages: PageText[] = []) => runRules(claims, { asOfYear: 2026, pages }).findings.filter((f) => f.severity !== 'low');
const conflicts = (claims: VerifiedClaim[]) => findings(claims).filter((f) => f.category === 'cross_slide_conflict');
const severities = (claims: VerifiedClaim[]) => conflicts(claims).map((f) => f.severity);

describe('a slide with several values of one figure has no single figure to compare', () => {
  const table = [
    vc(4, 'Bakeries $2.4M', 'arr', 2.4e6),
    vc(4, 'Cafes $1.1M', 'arr', 1.1e6),
    vc(4, 'All customers $3.5M', 'arr', 3.5e6),
  ];
  it('is cleared when any of them agrees', () => {
    expect(conflicts([...table, vc(9, 'ARR of $3.5M', 'arr', 3.5e6)])).toEqual([]);
  });
  it('is never serious when none agrees', () => {
    expect(severities([...table, vc(9, 'ARR of $5M', 'arr', 5e6)])).not.toContain('high');
  });
  it('covers "17 of the 29" style pairs', () => {
    const survey = [vc(2, '17 of the 29 salons we asked', 'customer_count', 17, 'count'), vc(2, '17 of the 29 salons we asked', 'customer_count', 29, 'count')];
    expect(conflicts([...survey, vc(6, '52 salons on the platform', 'customer_count', 52, 'count')])).toEqual([]);
  });
  it('still compares slides that each give one figure', () => {
    expect(severities([vc(4, 'ARR $3.5M', 'arr', 3.5e6), vc(9, 'ARR of $5M', 'arr', 5e6)])).toEqual(['high']);
    // The same figure twice on a slide is still one figure.
    expect(severities([vc(4, 'ARR $3.5M', 'arr', 3.5e6), vc(4, '$3.5M ARR today', 'arr', 3.5e6), vc(9, 'ARR of $5M', 'arr', 5e6)])).toEqual(['high']);
  });
});

describe('only figures the code understands can be a serious conflict', () => {
  it('asks to check a free-form label', () => {
    expect(severities([vc(3, 'Each audit takes 40 steps', 'audit_step_count', 40, 'count'), vc(8, 'Audits run 55 steps', 'audit_step_count', 55, 'count')])).toEqual(['medium']);
  });
  it('says nothing about a free-form figure after a stated change', () => {
    expect(conflicts([vc(3, 'Crews waited 50 minutes per job', 'wait_time', 50, 'count'), vc(8, 'the wait fell to 35 minutes', 'wait_time', 35, 'count')])).toEqual([]);
  });
  it('keeps company-level figures serious', () => {
    expect(severities([vc(3, 'CAC $900', 'cac', 900), vc(8, 'CAC $1,400', 'cac', 1400)])).toEqual(['high']);
    expect(severities([vc(3, 'Net burn $80K a month', 'burn_monthly', 80e3), vc(8, 'burn of $120K a month', 'burn_monthly', 120e3)])).toEqual(['high']);
  });
});

describe('market sizes', () => {
  const tam = vc(6, 'TAM $900M', 'tam', 900e6);
  it('does not compare a loss or spend figure with the market', () => {
    expect(conflicts([vc(2, 'Florists throw away $7 billion of stock every year', 'tam', 7e9), tam])).toEqual([]);
    expect(conflicts([vc(2, 'Gyms spend $2B a year on repairs', 'tam', 2e9), tam])).toEqual([]);
  });
  it('still compares two statements of a market', () => {
    expect(severities([vc(2, 'A $2B market', 'tam', 2e9), tam])).toEqual(['high']);
    expect(severities([vc(2, '$2B', 'tam', 2e9, 'usd', { statement: 'The total addressable market is $2B.' }), tam])).toEqual(['high']);
  });
});

describe('different things and very large gaps', () => {
  it('does not compare the market’s count with the company’s own', () => {
    const market = vc(5, '4,100 salons run 9,600 chairs', 'chair_count', 9600, 'count', { kind: 'market_size' });
    expect(conflicts([market, vc(7, 'our 310 chairs', 'chair_count', 310, 'count')])).toEqual([]);
    const users = vc(5, '2,400 clinics across the industry', 'customer_count', 2400, 'count');
    expect(conflicts([users, vc(7, 'We serve 300 clinics', 'customer_count', 300, 'count')])).toEqual([]);
  });
  it('is not serious above about 10x', () => {
    expect(severities([vc(3, 'ARR $200K', 'arr', 200e3), vc(8, 'ARR $4M', 'arr', 4e6)])).toEqual(['medium']);
    expect(conflicts([vc(3, '9,000 lockers', 'locker_count', 9000, 'count'), vc(8, '150 lockers', 'locker_count', 150, 'count')])).toEqual([]);
  });
});

describe('compound durations', () => {
  const typed = (quote: string, metric: string, value: number, unit: Claim['unit']) => normaliseClaim(vc(1, quote, metric, value, unit))!.value;
  it('reads both parts', () => {
    expect(typed('visits last 3 h 30 min', 'visit_hours', 3, 'count')).toBeCloseTo(3.5);
    expect(typed('visits last 3 hours and 30 minutes', 'visit_minutes', 3, 'count')).toBeCloseTo(210);
    expect(typed('a 1 year 6 months contract', 'contract_months', 1, 'months')).toBeCloseTo(18);
    expect(typed('a 2 yr 3 mo payback', 'payback_years', 2, 'years')).toBeCloseTo(2.25);
  });
  it('leaves a figure the Reader already converted, and other figures, alone', () => {
    expect(typed('visits last 3 h 30 min', 'visit_hours', 3.5, 'count')).toBe(3.5);
    expect(typed('12 sites, visits last 3 h 30 min', 'site_count', 12, 'count')).toBe(12);
    expect(typed('from 3 h to 30 min', 'visit_hours', 3, 'count')).toBe(3);
    // A count that happens to equal one part, and money, are not durations.
    expect(typed('3 crews, visits last 3 h 30 min', 'crew_count', 3, 'count')).toBe(3);
    expect(typed('$30 for a 3 h 30 min visit', 'unit_price', 30, 'usd')).toBe(30);
  });
});

describe('revenue per customer twelve times apart', () => {
  it('is one figure when one is the year and one the month', () => {
    expect(conflicts([vc(3, 'average revenue per shop is $24,000', 'arpu_monthly', 24000), vc(8, 'Revenue per shop per month $2,000', 'arpu_monthly', 2000)])).toEqual([]);
  });
  it('is two figures when both slides say "a month", or both "a year"', () => {
    expect(conflicts([vc(3, '$24,000 per shop per month', 'arpu_monthly', 24000), vc(8, '$2,000 per shop per month', 'arpu_monthly', 2000)])).toHaveLength(1);
    expect(conflicts([vc(3, '$24,000 per shop a year', 'arpu_annual', 24000), vc(8, '$2,000 per shop a year', 'arpu_annual', 2000)])).toHaveLength(1);
  });
});

describe('a lifetime value limited to a stated life', () => {
  const inputs = (quote: string, ltv: number) => [
    vc(8, 'ARPU $200 / month', 'arpu_monthly', 200),
    vc(8, 'churn 2% a month', 'churn_monthly', 2, 'percent'),
    vc(8, 'gross margin 70%', 'gross_margin', 70, 'percent'),
    vc(8, 'CAC $1,200', 'cac', 1200),
    vc(8, quote, 'ltv', ltv),
  ];
  it('is not contradicted by churn when the slide names the years', () => {
    const quote = 'Lifetime value on a three-year life: $5,040';
    expect(findings(inputs(quote, 5040), [page(8, quote)])).toEqual([]);
    expect(findings(inputs('5-year lifetime value: $5,040', 5040), [page(8, '5-year lifetime value: $5,040')])).toEqual([]);
  });
  it('is not contradicted by churn when the slide multiplies it out with a life', () => {
    const line = 'Lifetime value: $200 × 70% × 36 = $5,040';
    expect(findings(inputs('= $5,040', 5040), [page(8, line)])).toEqual([]);
    expect(findings(inputs('LTV $5,040', 5040), [page(8, 'LTV $5,040', '$200 × 70% × 36 months = $5,040')])).toEqual([]);
  });
  it('is still checked without a stated limit, or when the life is longer than churn allows', () => {
    expect(findings(inputs('LTV $5,040', 5040), [page(8, 'LTV $5,040')])).toHaveLength(1);
    const long = 'Lifetime value: $200 × 70% × 72 = $10,080';
    expect(findings(inputs('= $10,080', 10080), [page(8, long)])).toHaveLength(1);
  });
});
