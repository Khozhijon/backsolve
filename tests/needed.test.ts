import { describe, expect, it } from 'vitest';
import { countNoun, settleNeeded } from '../src/audit/needed';
import { runRules } from '../src/audit/rules';
import { capVisual } from '../src/audit/severity';
import type { VerifiedClaim } from '../src/schema/claim';
import type { Finding } from '../src/schema/finding';
import {
  bottomUpMarket,
  growthRate,
  ltvCacRatio,
  marketFunnel,
  revenueMath,
  runway,
  shareSum,
  unitEconomics,
  writtenProduct,
  type ToolResult,
} from '../src/tools/calculators';
import { neededText } from '../src/ui/format';

const text = (r: ToolResult) => (r.needed ?? []).map(neededText).join(' ').replaceAll('{noun}', 'customers');

describe('what would have to be true: one input solved for, never advice', () => {
  it('market size: the customer count or the price the stated size needs', () => {
    const r = bottomUpMarket({ customers: 214_000, price: 2220, perYear: 1, claimedMarket: 575e6, explicitProduct: true });
    expect(text(r)).toBe('For the $575M market size to hold, it would take 259,009 customers at $2,220 each (the deck says 214,000), or $2,687 from each of 214,000 customers (the deck says $2,220).');
    const monthly = bottomUpMarket({ customers: 1000, price: 50, perYear: 12, claimedMarket: 6e6 });
    expect(text(monthly)).toContain('10,000 customers at $50 a month each');
    expect(text(monthly)).toContain('$500 a month from each of 1,000 customers');
    // Holds, or close enough for an estimate: nothing to solve for.
    expect(bottomUpMarket({ customers: 1000, price: 50, perYear: 12, claimedMarket: 1e6 }).needed).toBeUndefined();
  });

  it('a written sum: each factor in turn, but not the 12 months and not a share above 100%', () => {
    const r = writtenProduct({ factors: [{ value: 3200, kind: 'count', noun: true }, { value: 18, kind: 'percent' }, { value: 4900, kind: 'currency' }], claimed: 4.1e6, monthly: false });
    expect(text(r)).toContain('4,649 customers (the deck says 3,200)');
    expect(text(r)).toContain('a share of 26.1% (the deck says 18%)');
    expect(text(r)).toContain('$7,118 as the price (the deck says $4,900)');
    const yearly = writtenProduct({ factors: [{ value: 3000, kind: 'count', noun: true }, { value: 185, kind: 'currency' }, { value: 12, kind: 'count' }], claimed: 8e6, monthly: true });
    expect(yearly.needed![0]!.options.map((o) => o.stated)).toEqual([3000, 185]);
    const tooBig = writtenProduct({ factors: [{ value: 100, kind: 'count', noun: true }, { value: 90, kind: 'percent' }], claimed: 500, monthly: false });
    expect(tooBig.needed![0]!.options.map((o) => o.unit)).toEqual(['count']);
    // A monthly price under a total that may be monthly or yearly: two readings, so nothing.
    expect(writtenProduct({ factors: [{ value: 100, kind: 'count' }, { value: 50, kind: 'percent' }, { value: 20, kind: 'currency' }], claimed: 9999, monthly: true }).needed).toBeUndefined();
  });

  it('runway: the burn or the cash the stated months need', () => {
    const r = runway({ cash: 1.9e6, monthlyNetBurn: 210_000, claimedMonths: 14 });
    expect(text(r)).toBe('For 14 months of runway to hold, it would take $135.7K of monthly net burn (the deck says $210K), or $2.94M of cash (the deck says $1.9M).');
    expect(runway({ cash: 1.2e6, monthlyNetBurn: 100_000, claimedMonths: 12 }).needed).toBeUndefined();
  });

  it('ARR: the MRR it needs', () => {
    expect(text(revenueMath({ mrr: 96_000, arr: 1.5e6 }))).toBe('For the $1.5M ARR to hold, it would take $125K of MRR (the deck says $96K).');
    expect(revenueMath({ mrr: 100_000, arr: 1.2e6 }).needed).toBeUndefined();
  });

  it('revenue from users × conversion × price: whichever one is solved for', () => {
    const t = text(revenueMath({ users: 10_000, conversion: 0.04, priceMonthly: 20, claimedMonthlyRevenue: 12_000 }));
    expect(t).toContain('15,000 customers (the deck says 10,000)');
    expect(t).toContain('a paying conversion of 6% (the deck says 4%)');
    expect(t).toContain('$30 a month from each paying user (the deck says $20)');
    // A conversion above 100% is not a way for the figure to hold.
    expect(text(revenueMath({ users: 100, conversion: 0.5, priceMonthly: 10, claimedMonthlyRevenue: 5000 }))).not.toContain('conversion');
  });

  it('LTV, LTV:CAC and payback: churn, revenue or CAC', () => {
    const base = { arpuMonthly: 185, churnMonthly: 0.025, grossMargin: 0.62, cac: 1150 };
    expect(text(unitEconomics({ ...base, claimedLtv: 7400 }))).toBe('For the $7,400 LTV to hold, it would take monthly churn of 1.55% (the deck says 2.5%), or $298 of monthly ARPU (the deck says $185).');
    expect(text(unitEconomics({ ...base, claimedLtvCac: 6.4 }))).toBe('For 6.4× LTV:CAC to hold, it would take $717 of CAC (the deck says $1,150), or monthly churn of 1.56% (the deck says 2.5%).');
    expect(text(unitEconomics({ ...base, claimedPaybackMonths: 6 }))).toBe('For a 6-month CAC payback to hold, it would take $688 of CAC (the deck says $1,150).');
    const yearly = text(unitEconomics({ revenueAnnual: 4800, churnAnnual: 0.09, grossMargin: 0.8, claimedLtv: 80_000 }));
    expect(yearly).toContain('annual churn of 4.8% (the deck says 9%)');
    expect(yearly).toContain('of annual revenue per customer (the deck says $4,800)');
    // No stated margin: the margin would be our assumption.
    expect(unitEconomics({ arpuMonthly: 185, churnMonthly: 0.025, cac: 1150, claimedLtv: 20_000, claimedLtvCac: 20 }).needed).toBeUndefined();
    expect(unitEconomics({ ...base, claimedLtv: 4588 }).needed).toBeUndefined();
  });

  it('LTV:CAC with only LTV and CAC given', () => {
    expect(text(ltvCacRatio({ ltv: 3000, cac: 1000, claimed: 5 }))).toBe('For 5× LTV:CAC to hold, it would take $600 of CAC (the deck says $1,000), or $5,000 of LTV (the deck says $3,000).');
    expect(ltvCacRatio({ ltv: 3000, cac: 1000, claimed: 3 }).needed).toBeUndefined();
  });

  it('growth: the end value the stated rate or multiple needs', () => {
    const rate = growthRate({ start: 40_000, end: 96_000, periods: 9, periodUnit: 'month', claimedRate: 0.2 });
    expect(rate.needed![0]!.options[0]!.value).toBeCloseTo(40_000 * 1.2 ** 9);
    expect(neededText(rate.needed![0]!)).toMatch(/^For 20\.0% growth a month over 9 months to hold, it would take a latest figure of /);
    const multiple = growthRate({ start: 100, end: 200, periods: 2, periodUnit: 'year', claimedMultiple: 3 });
    expect(multiple.needed![0]!.options[0]!.value).toBe(300);
    expect(growthRate({ start: 100, end: 200, periods: 1, periodUnit: 'year', claimedRate: 1 }).needed).toBeUndefined();
  });

  it('nothing where no single input can be solved for', () => {
    expect(shareSum({ label: 'x', parts: [0.6, 0.6] }).needed).toBeUndefined();
    expect(marketFunnel({ tam: 1e6, sam: 2e6 }).needed).toBeUndefined();
  });

  it('never reads as advice to change a figure', () => {
    const all = [
      bottomUpMarket({ customers: 214_000, price: 2220, perYear: 1, claimedMarket: 575e6, explicitProduct: true }),
      runway({ cash: 1.9e6, monthlyNetBurn: 210_000, claimedMonths: 14 }),
      unitEconomics({ arpuMonthly: 185, churnMonthly: 0.025, grossMargin: 0.62, cac: 1150, claimedLtv: 7400, claimedLtvCac: 6.4, claimedPaybackMonths: 4 }),
    ].map(text);
    for (const t of all) expect(t).not.toMatch(/\b(?:should|change|raise|reduce|increase|cut|fix|update|improve)\b/i);
  });
});

const claim = (id: string, metric: string, quote: string, value: number, unit: VerifiedClaim['unit'], status: VerifiedClaim['verification']['status'] = 'exact'): VerifiedClaim => ({
  id,
  page: 1,
  quote,
  statement: quote,
  kind: 'other',
  metric,
  value,
  unit,
  period: null,
  source: null,
  from: 'text',
  verification: { status, page: 1 },
});

describe('what would have to be true: which findings show it', () => {
  const claims = (status: VerifiedClaim['verification']['status'] = 'exact', cash = 'Cash $1.9M') => [
    claim('c1', 'cash', cash, 1_900_000, 'usd', status),
    claim('c2', 'burn_monthly', 'Net burn $210K a month', 210_000, 'usd'),
    claim('c3', 'runway_months', 'Runway 14 months', 14, 'months'),
  ];
  const found = (cs: VerifiedClaim[]) => capVisual(runRules(cs, { asOfYear: 2026 }).findings, cs).find((f) => f.tool === 'runway')!;

  it('a serious, grounded finding carries it', () => {
    expect(found(claims()).needed).toHaveLength(1);
  });

  it('nothing when a figure was read from a picture, or is rounded off or a range', () => {
    expect(found(claims('visual')).severity).toBe('medium');
    expect(found(claims('visual')).needed).toBeUndefined();
    expect(found(claims('exact', 'Cash ~$1.9M')).needed).toBeUndefined();
  });

  it('nothing on a "to check" or ungrounded finding', () => {
    const f = found(claims());
    for (const patch of [{ severity: 'medium' as const }, { grounded: false }]) {
      expect(settleNeeded({ ...f, ...patch } as Finding, claims()).needed).toBeUndefined();
    }
  });

  it('a written market sum names what is counted, and a "12 metros" beside it does not hide it', () => {
    const slide = 'SAM\n$575M\n214,000 independent restaurants in\nour 12 metros × $2,220 annual\nARPU = $575M';
    const cs = [claim('s', 'sam', '$575M', 575e6, 'usd'), claim('n', 'customer_count', '214,000 independent restaurants', 214_000, 'count')];
    const f = capVisual(runRules(cs, { asOfYear: 2026, pages: [{ page: 1, text: slide }] }).findings, cs).find((x) => x.tool === 'bottom_up_market')!;
    expect(neededText(f.needed![0]!)).toContain('259,009 restaurants at $2,220 each');
    // Two counts of like size: which one is the market is not certain.
    const two = 'SAM $575M\n214,000 restaurants in 190,000 towns × $2,220 = $575M';
    const g = runRules(cs, { asOfYear: 2026, pages: [{ page: 1, text: two }] }).findings.find((x) => x.tool === 'bottom_up_market')!;
    expect(g.needed).toBeUndefined();
  });

  it('counted nouns', () => {
    expect(countNoun(['214,000 independent restaurants in our 12 metros'], 214_000)).toBe('restaurants');
    expect(countNoun(['3,000 business owners'], 3000)).toBe('owners');
    expect(countNoun(['TAM: 40,000 US clinics'], 40_000)).toBe('clinics');
    expect(countNoun(['$2M from 500'], 500)).toBeUndefined();
  });
});
