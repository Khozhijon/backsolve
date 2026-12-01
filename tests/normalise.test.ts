import { describe, expect, it } from 'vitest';
import { ClaimSchema, type Claim } from '../src/schema/claim';
import { annualise, detectCadence, normaliseClaim, parsePeriod } from '../src/verify/normalise';

const claim = (over: Partial<Claim>): Claim =>
  ClaimSchema.parse({
    id: 'c',
    page: 1,
    quote: '$1.2M ARR',
    statement: 's',
    kind: 'revenue',
    metric: 'arr',
    value: 1_200_000,
    unit: 'usd',
    period: null,
    source: null,
    from: 'text',
    ...over,
  });

describe('parsePeriod', () => {
  it('reads quarters, halves, fiscal years, months and plain years', () => {
    expect(parsePeriod('Q3 2026')).toMatchObject({ quarter: 3, year: 2026, fiscal: false });
    expect(parsePeriod('FY25')).toMatchObject({ year: 2025, fiscal: true });
    expect(parsePeriod("H2 '25")).toMatchObject({ half: 2, year: 2025 });
    expect(parsePeriod('as of Dec 2026')).toMatchObject({ month: 12, year: 2026 });
    expect(parsePeriod('2027')).toMatchObject({ year: 2027 });
    expect(parsePeriod('monthly')).toBeNull();
    expect(parsePeriod(null)).toBeNull();
  });
});

describe('detectCadence', () => {
  it('finds monthly, quarterly and annual wording', () => {
    expect(detectCadence('$85/mo per seat')).toBe('monthly');
    expect(detectCadence('MRR $96K')).toBe('monthly');
    expect(detectCadence(null, null, 'churn_monthly')).toBe('monthly');
    expect(detectCadence('Quarterly bookings')).toBe('quarterly');
    expect(detectCadence('$1.2M ARR')).toBe('annual');
    expect(detectCadence('grew 3x YoY')).toBe('annual');
    expect(detectCadence('140 customers')).toBeNull();
  });
});

describe('normaliseClaim', () => {
  it('turns "4%" into a 0.04 ratio whether the Reader gave 4 or 0.04', () => {
    const q = 'Monthly churn 4%';
    expect(normaliseClaim(claim({ quote: q, value: 4, unit: 'percent', metric: 'churn_monthly' }))).toMatchObject({ value: 0.04, unit: 'ratio', cadence: 'monthly' });
    expect(normaliseClaim(claim({ quote: q, value: 0.04, unit: 'percent', metric: 'churn_monthly' }))?.value).toBeCloseTo(0.04);
  });

  it('keeps a 0.5% churn as 0.005, not 0.5', () => {
    expect(normaliseClaim(claim({ quote: 'churn 0.5% per month', value: 0.5, unit: 'percent', metric: 'churn_monthly' }))?.value).toBeCloseTo(0.005);
  });

  it('keeps approx, lower bound, run-rate and range flags', () => {
    expect(normaliseClaim(claim({ quote: '~$2M ARR run-rate', value: 2_000_000 }))).toMatchObject({ approx: true, runRate: true, cadence: 'annual' });
    expect(normaliseClaim(claim({ quote: '10K+ users', value: 10_000, unit: 'count', metric: 'users' }))).toMatchObject({ atLeast: true });
    expect(normaliseClaim(claim({ quote: 'raising $10–20M', value: 10_000_000, metric: 'raise' }))?.range).toEqual({ low: 10_000_000, high: 20_000_000 });
    expect(normaliseClaim(claim({ quote: 'gross margin 60-70%', value: 60, unit: 'percent', metric: 'gross_margin' }))?.range).toEqual({ low: 0.6, high: 0.7 });
  });

  it('takes the period from the claim, else from the quote', () => {
    expect(normaliseClaim(claim({ period: 'Q3 2026' }))?.period).toMatchObject({ quarter: 3, year: 2026 });
    expect(normaliseClaim(claim({ quote: 'FY25 revenue $800K', value: 800_000, metric: 'revenue' }))?.period).toMatchObject({ year: 2025, fiscal: true });
  });

  it('returns null for non-numeric claims', () => {
    expect(normaliseClaim(claim({ value: null, unit: 'none' }))).toBeNull();
  });
});

describe('annualise', () => {
  it('scales by cadence and refuses unknown cadence', () => {
    const mrr = normaliseClaim(claim({ quote: 'MRR $96K', value: 96_000, metric: 'mrr' }))!;
    expect(annualise(mrr)).toBe(1_152_000);
    expect(annualise({ ...mrr, cadence: null })).toBeNull();
  });
});
