import { describe, expect, it } from 'vitest';
import { hasAttribution } from '../src/audit/rules';
import { ClaimSchema, type VerifiedClaim } from '../src/schema/claim';
import { findConflicts } from '../src/verify/consistency';
import { spotNumbers } from '../src/verify/spotter';

const read = (t: string) => spotNumbers(1, t).map((s) => s.value);

describe('"m" and "t" are not always million and trillion', () => {
  it('reads "18m runway" as 18 months', () => {
    expect(read('18m runway')).toEqual([18]);
    expect(read('Runway: 18m')).toEqual([18]);
    expect(read('18m of runway')).toEqual([18]);
    expect(read('12-18m runway')).toEqual([12, 18]);
  });
  it('reads "500t CO2" as 500 tonnes', () => {
    expect(read('We cut 500t CO2 a year')).toEqual([500]);
  });
  it('still reads millions and trillions', () => {
    expect(read('18m users')).toEqual([18e6]);
    expect(read('Runway needs $2m')).toEqual([2e6]);
    expect(read('TAM $2t')).toEqual([2e12]);
    expect(read('A 1.2T market')).toEqual([1.2e12]);
  });
});

describe('"from X to Y" growth is two figures, not a range', () => {
  const ranged = (t: string) => spotNumbers(1, t).some((s) => s.rangeWith !== undefined);
  it('does not link a before and an after', () => {
    expect(ranged('ARR grew from $1M to $3M')).toBe(false);
    expect(ranged('Revenue from $1M to $3M in a year')).toBe(false);
    const claim = (id: string, page: number, quote: string, value: number): VerifiedClaim => ({
      ...ClaimSchema.parse({ id, page, quote, statement: quote, kind: 'other', metric: 'arr', value, unit: 'usd', period: null, source: 'x', from: 'text' }),
      verification: { status: 'exact', page },
    });
    expect(findConflicts([claim('a', 2, 'ARR grew from $1M to $3M', 3e6), claim('b', 7, '$1.4M ARR', 1.4e6)])).toHaveLength(1);
  });
  it('does not set the starting figure against the current one', () => {
    const claim = (id: string, page: number, quote: string, value: number): VerifiedClaim => ({
      ...ClaimSchema.parse({ id, page, quote, statement: quote, kind: 'other', metric: 'arr', value, unit: 'usd', period: null, source: 'x', from: 'text' }),
      verification: { status: 'exact', page },
    });
    expect(findConflicts([claim('a', 2, 'ARR grew from $1M to $3M', 1e6), claim('b', 7, '$3M ARR', 3e6)])).toHaveLength(0);
  });
  it('shares a scale written once', () => {
    expect(read('ARR grew from $1 to $3M')).toEqual([1e6, 3e6]);
    expect(read('$1-2m ARR')).toEqual([1e6, 2e6]);
  });
  it('still links real ranges', () => {
    expect(ranged('Priced from $10 to $20 per seat')).toBe(true);
    expect(ranged('Deals of $10 to $20M')).toBe(true);
    expect(ranged('Margins of 10-20%')).toBe(true);
  });
});

describe('open source is not a source', () => {
  it('does not count it as a citation', () => {
    expect(hasAttribution('TAM $4B\nBuilt on open source software')).toBe(false);
    expect(hasAttribution('Open-source core\nTAM $4B')).toBe(false);
    expect(hasAttribution('TAM $4B\nOur source code is audited')).toBe(false);
  });
  it('still sees real citations', () => {
    expect(hasAttribution('TAM $4B\nSource: Gartner 2025')).toBe(true);
    expect(hasAttribution('Built on open source software\nSources: Census')).toBe(true);
    expect(hasAttribution('According to the Census Bureau')).toBe(true);
  });
});
