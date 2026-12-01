import { describe, expect, it } from 'vitest';
import { isMetricSpan, spotNumbers, type NumberSpan } from '../src/verify/spotter';

const pick = (s: NumberSpan) => ({ raw: s.raw, kind: s.kind, value: s.value });
const spot = (text: string) => spotNumbers(1, text);

describe('spotNumbers', () => {
  it('reads currency with scales', () => {
    expect(spot('ARR $1.2M, MRR $96K, TAM $4.2B, raise $1,500,000').map(pick)).toEqual([
      { raw: '$1.2M', kind: 'currency', value: 1_200_000 },
      { raw: '$96K', kind: 'currency', value: 96_000 },
      { raw: '$4.2B', kind: 'currency', value: 4_200_000_000 },
      { raw: '$1,500,000', kind: 'currency', value: 1_500_000 },
    ]);
  });

  it('reads word scales, MM and bn', () => {
    expect(spot('a $3 million seed, $5MM later, €2bn market').map(pick)).toEqual([
      { raw: '$3 million', kind: 'currency', value: 3_000_000 },
      { raw: '$5MM', kind: 'currency', value: 5_000_000 },
      { raw: '€2bn', kind: 'currency', value: 2_000_000_000 },
    ]);
  });

  it('reads percents, multiples and plain counts', () => {
    expect(spot('churn 4% monthly, LTV:CAC 9.1×, 3x growth, 1,200 customers, 18 months').map(pick)).toEqual([
      { raw: '4%', kind: 'percent', value: 4 },
      { raw: '9.1×', kind: 'multiple', value: 9.1 },
      { raw: '3x', kind: 'multiple', value: 3 },
      { raw: '1,200', kind: 'count', value: 1200 },
      { raw: '18', kind: 'count', value: 18 },
    ]);
  });

  it('marks approx and plus', () => {
    const [a, b] = spot('~42% margin and 10K+ users');
    expect(a).toMatchObject({ raw: '~42%', approx: true, value: 42 });
    expect(b).toMatchObject({ raw: '10K+', plus: true, value: 10_000 });
    expect(spot('about $2M')[0]).toMatchObject({ approx: true, value: 2_000_000 });
  });

  it('separates years and periods from metrics', () => {
    const spans = spot('Founded 2021. FY25 revenue $800K, Q3 bookings up 20%');
    expect(spans.map((s) => [s.raw, s.kind])).toEqual([
      ['2021', 'year'],
      ['FY25', 'period'],
      ['$800K', 'currency'],
      ['Q3', 'period'],
      ['20%', 'percent'],
    ]);
    expect(spans.find((s) => s.raw === 'FY25')?.value).toBe(2025);
    expect(spans.filter(isMetricSpan)).toHaveLength(2);
  });

  it('skips tokens glued to letters (B2B, 5G, 3D)', () => {
    expect(spot('B2B SaaS on 5G with 3D scans')).toEqual([]);
  });

  it('links ranges and shares the scale written once', () => {
    const spans = spot('raising $10–20M; margin 60-70%');
    expect(spans.map(pick)).toEqual([
      { raw: '$10', kind: 'currency', value: 10_000_000 },
      { raw: '20M', kind: 'currency', value: 20_000_000 },
      { raw: '60', kind: 'percent', value: 60 },
      { raw: '70%', kind: 'percent', value: 70 },
    ]);
    expect(spans[0]?.rangeWith).toBe(1);
    expect(spans[1]?.currency).toBe('$');
  });

  it('does not treat a year range as a value range', () => {
    const spans = spot('2024-2026 plan');
    expect(spans.map((s) => s.kind)).toEqual(['year', 'year']);
    expect(spans[0]?.rangeWith).toBeUndefined();
  });

  it('gives exact offsets into the page text', () => {
    const text = 'Traction\n$1.2M ARR';
    const [s] = spot(text);
    expect(text.slice(s!.start, s!.end)).toBe('$1.2M');
  });

  it('reads negatives', () => {
    expect(spot('net burn -$120K per month')[0]).toMatchObject({ value: -120_000, kind: 'currency' });
  });
});
