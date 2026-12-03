import { describe, expect, it } from 'vitest';
import { ClaimSchema, type VerifiedClaim } from '../src/schema/claim';
import { canonicalMetric, claimMetric, findConflicts } from '../src/verify/consistency';

let n = 0;
const vc = (page: number, quote: string, metric: string, value: number, over: Partial<VerifiedClaim> = {}): VerifiedClaim => ({
  ...ClaimSchema.parse({
    id: `c${++n}`,
    page,
    quote,
    statement: quote,
    kind: 'revenue',
    metric,
    value,
    unit: 'usd',
    period: null,
    source: null,
    from: 'text',
  }),
  verification: { status: 'exact', page },
  ...over,
});

describe('canonicalMetric', () => {
  it('maps aliases', () => {
    expect(canonicalMetric('Annual Recurring Revenue')).toBe('arr');
    expect(canonicalMetric('monthly-churn')).toBe('churn_monthly');
  });
});

describe('findConflicts', () => {
  it('flags the same metric with different values on two slides', () => {
    const out = findConflicts([vc(3, '$1.2M ARR', 'arr', 1.2e6), vc(7, 'ARR of $1.45M', 'annual_recurring_revenue', 1.45e6)]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ metric: 'arr', pages: [3, 7] });
    expect(out[0]!.gap).toBeCloseTo(0.172, 2);
  });

  it('accepts rounding within 2% and wider for "~"', () => {
    expect(findConflicts([vc(3, '$1.2M ARR', 'arr', 1.2e6), vc(7, '$1.21M ARR', 'arr', 1.21e6)])).toEqual([]);
    expect(findConflicts([vc(3, '~$1.3M ARR', 'arr', 1.3e6), vc(7, '$1.2M ARR', 'arr', 1.2e6)])).toEqual([]);
  });

  it('does not compare a company figure with a target or an industry benchmark', () => {
    const actual = vc(1, '768 restaurants', 'customer_count', 768, { statement: 'The company serves 768 restaurants.' } as Partial<VerifiedClaim>);
    const target = vc(12, '3,000 restaurants live', 'customer_count', 3000, { statement: 'Target is 3,000 restaurants live.' } as Partial<VerifiedClaim>);
    expect(findConflicts([actual, target])).toHaveLength(0);
    const bench = vc(2, 'pre-tax margin is 4.8%', 'gross_margin', 4.8, { statement: 'Median full-service restaurant pre-tax margin is 4.8%.', unit: 'percent' } as Partial<VerifiedClaim>);
    const margin = vc(8, 'Gross margin 62%', 'gross_margin', 62, { statement: 'Gross margin is 62%.', unit: 'percent' } as Partial<VerifiedClaim>);
    expect(findConflicts([bench, margin])).toHaveLength(0);
  });

  it('compares two targets only when the slides give them the same period', () => {
    // Seen live: "our 12 metros" labelled as a target against "20 metros" in the 18-month plan.
    const now = vc(4, '12 metros', 'target_metros', 12, { unit: 'count' });
    const plan = vc(12, '20 metros', 'target_metros', 20, { unit: 'count', period: '18-month' });
    expect(findConflicts([now, plan])).toEqual([]);
    const a = vc(4, 'target 3,000 restaurants', 'target_customer_count', 3000, { unit: 'count', period: 'by 2027' });
    const b = vc(12, 'target 5,000 restaurants', 'target_customer_count', 5000, { unit: 'count', period: 'by 2027' });
    expect(findConflicts([a, b])).toHaveLength(1);
  });

  it('reads a yearly run-rate and a monthly figure as one number when they agree', () => {
    const rate = vc(1, '$17.3M GMV run-rate (Oct 2026 × 12)', 'gmv', 17.3e6, { period: 'Oct 2026' });
    const month = vc(7, 'Monthly GMV $1.44M', 'gmv', 1.44e6, { period: 'Oct 2026' });
    expect(findConflicts([rate, month])).toEqual([]);
    expect(findConflicts([rate, vc(7, 'Monthly GMV $1.1M', 'gmv', 1.1e6, { period: 'Oct 2026' })])).toHaveLength(1);
  });

  it('corrects the key when the slide words say it is a unit price or a renewal rate', () => {
    // Both seen live on dev decks: a session price keyed as monthly revenue per user, a renewal rate keyed as churn.
    expect(claimMetric({ metric: 'arpu_monthly', quote: 'Average session price (60 min) $48 / hour', period: 'per hour' })).toBe('unit_price');
    expect(claimMetric({ metric: 'arpu_monthly', quote: 'Net revenue per active student / month $33.79', period: 'Oct 2026' })).toBe('arpu_monthly');
    expect(claimMetric({ metric: 'churn_annual', quote: '91% acre renewal rate', period: null })).toBe('retention_rate');
    expect(claimMetric({ metric: 'churn_annual', quote: 'Annual logo churn 9%', period: 'annual' })).toBe('churn_annual');
  });

  it('does not compare different periods', () => {
    const out = findConflicts([vc(3, 'ARR $1.2M', 'arr', 1.2e6, { period: 'Q3 2026' }), vc(7, 'ARR $0.8M', 'arr', 0.8e6, { period: 'Q4 2025' })]);
    expect(out).toEqual([]);
  });

  it('treats ranges and lower bounds as intervals', () => {
    expect(findConflicts([vc(2, 'raising $10–20M', 'raise', 10e6), vc(12, 'We are raising $15M', 'raise', 15e6)])).toEqual([]);
    expect(findConflicts([vc(2, '10K+ users', 'users', 10_000, { unit: 'count' }), vc(6, '12,400 users', 'users', 12_400, { unit: 'count' })])).toEqual([]);
    expect(findConflicts([vc(2, '10K+ users', 'users', 10_000, { unit: 'count' }), vc(6, '7,000 users', 'users', 7_000, { unit: 'count' })])).toHaveLength(1);
  });

  it('ignores rejected claims and same-page repeats', () => {
    const rejected = vc(7, 'ARR $2M', 'arr', 2e6, { verification: { status: 'rejected', reason: 'quote_not_on_page', page: 7 } });
    expect(findConflicts([vc(3, '$1.2M ARR', 'arr', 1.2e6), rejected])).toEqual([]);
    expect(findConflicts([vc(3, '$1.2M ARR', 'arr', 1.2e6), vc(3, 'ARR $1.5M', 'arr', 1.5e6)])).toEqual([]);
  });

  it('compares percentages as fractions whatever form the Reader used', () => {
    const a = vc(8, 'monthly churn 4%', 'churn_monthly', 4, { unit: 'percent' });
    const b = vc(9, 'churn of 1.5% a month', 'churn', 0.015, { unit: 'percent' });
    const out = findConflicts([a, b]);
    expect(out).toHaveLength(1);
    expect(out[0]!.explanation).toMatch(/4\.0%.*1\.5%/);
  });
});
