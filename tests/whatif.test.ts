import { describe, expect, it } from 'vitest';
import type { AnswerFigure } from '../src/agents/figures';
import { whatIf } from '../src/agents/whatif';
import type { VerifiedClaim } from '../src/schema/claim';
import type { Finding } from '../src/schema/finding';

const claim = (id: string, metric: string, value: number, unit: string) => ({ id, metric, value, unit }) as unknown as VerifiedClaim;
const figure = (raw: string, value: number, status: AnswerFigure['status'] = 'new'): AnswerFigure => ({ raw, value, status, pages: [], material: true });
const finding = (category: Finding['category'], claimIds: string[], implied: Finding['implied'] = []) => ({ category, claimIds, implied }) as unknown as Finding;

const market = finding('bottom_up_market', ['sam', 'n', 'price'], [{ key: 'implied_market', label: '', value: 475_080_000, unit: 'money', deckValue: 575_000_000 }]);
const marketClaims = [claim('sam', 'sam', 575_000_000, 'usd'), claim('n', 'addressable_restaurant_count', 214_000, 'count'), claim('price', 'arpu_annual', 2220, 'usd')];

const runway = finding('runway', ['cash', 'burn', 'months']);
const runwayClaims = [claim('cash', 'cash', 1_900_000, 'usd'), claim('burn', 'burn_monthly', 210_000, 'usd'), claim('months', 'runway_months', 14, 'months')];

describe('what would the founder’s number do', () => {
  it('runs a new count through the sum the slide writes out', () => {
    expect(whatIf(market, marketClaims, [figure('260,000', 260_000)])).toEqual(['With 260,000 in place of 214,000, the slide’s sum gives $577.2M, which matches its $575M.']);
  });

  it('says so when the number does not close the gap', () => {
    expect(whatIf(market, marketClaims, [figure('230,000', 230_000)])[0]).toContain('still not its $575M');
  });

  it('runs a new monthly burn through the runway', () => {
    expect(whatIf(runway, runwayClaims, [figure('$135K', 135_000)])).toEqual(['With $135K in place of $210K, the cash lasts 14.1 months, which matches the slide’s 14.']);
  });

  it('stays quiet for figures on the slides, of another sort, or far from every input', () => {
    expect(whatIf(market, marketClaims, [figure('214,000', 214_000, 'on_slides')])).toEqual([]);
    expect(whatIf(market, marketClaims, [figure('12%', 12)])).toEqual([]);
    expect(whatIf(runway, runwayClaims, [figure('$40', 40)])).toEqual([]);
    expect(whatIf(finding('share_sum', []), [], [figure('10%', 10)])).toEqual([]);
  });
});
