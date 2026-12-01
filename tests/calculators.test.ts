import { describe, expect, it } from 'vitest';
import {
  bottomUpMarket,
  growthRate,
  marketFunnel,
  projectionShape,
  revenueMath,
  runway,
  shareSum,
  unitEconomics,
} from '../src/tools/calculators';

describe('growth_rate', () => {
  it('recomputes CAGR and flags a wrong claimed rate', () => {
    // 100 → 400 in 2 years: 4× overall, 100% per year.
    const ok = growthRate({ start: 100, end: 400, periods: 2, periodUnit: 'year', claimedRate: 1.0 });
    expect(ok.verdict).toBe('consistent');
    expect(ok.result.rate).toBeCloseTo(1.0);
    const bad = growthRate({ start: 100, end: 400, periods: 2, periodUnit: 'year', claimedRate: 1.5 });
    expect(bad.verdict).toBe('inconsistent');
    expect(bad.implied[0]).toMatchObject({ key: 'implied_rate', deckValue: 1.5 });
  });

  it('checks a claimed overall multiple', () => {
    expect(growthRate({ start: 200, end: 500, periods: 2, periodUnit: 'year', claimedMultiple: 3 }).verdict).toBe('inconsistent');
    expect(growthRate({ start: 200, end: 600, periods: 2, periodUnit: 'year', claimedMultiple: 3 }).verdict).toBe('consistent');
  });

  it('is unverifiable without positive inputs', () => {
    expect(growthRate({ start: 0, end: 5, periods: 1, periodUnit: 'year' }).verdict).toBe('unverifiable');
  });
});

describe('market_funnel', () => {
  it('passes a sane funnel and gives the implied SOM share', () => {
    // SOM 50M of SAM 1B = 5%.
    const r = marketFunnel({ tam: 10e9, sam: 1e9, som: 50e6, years: 5 });
    expect(r.verdict).toBe('consistent');
    expect(r.implied[0]?.value).toBeCloseTo(0.05);
  });

  it('flags SOM above 10% of SAM within 5 years as aggressive, not wrong', () => {
    expect(marketFunnel({ tam: 10e9, sam: 1e9, som: 200e6, years: 4 }).verdict).toBe('aggressive');
    expect(marketFunnel({ tam: 10e9, sam: 1e9, som: 200e6, years: 10 }).verdict).toBe('consistent');
  });

  it('flags an inverted funnel', () => {
    expect(marketFunnel({ tam: 10e9, sam: 12e9, som: 1e8 }).verdict).toBe('inconsistent');
    expect(marketFunnel({ tam: 1e9, som: 2e9 }).verdict).toBe('inconsistent');
  });
});

describe('bottom_up_market', () => {
  it('flags a claimed market more than 3× away from customers × price × frequency', () => {
    // 10,000 × $100 × 12 = $12M vs claimed $50M (4.2× apart).
    const r = bottomUpMarket({ customers: 10_000, price: 100, perYear: 12, claimedMarket: 50e6 });
    expect(r.result.computed).toBe(12e6);
    expect(r.verdict).toBe('inconsistent');
    expect(r.implied[0]?.value).toBeCloseTo(5000); // $50M ÷ 10,000 customers per year
    expect(bottomUpMarket({ customers: 10_000, price: 100, perYear: 12, claimedMarket: 20e6 }).verdict).toBe('consistent');
  });
});

describe('unit_economics', () => {
  const base = { arpuMonthly: 85, grossMargin: 0.78, churnMonthly: 0.04, cac: 610 };

  it('recomputes LTV, LTV:CAC and payback', () => {
    // LTV = 85 × 0.78 ÷ 0.04 = 1657.5; ÷ 610 = 2.72×; payback = 610 ÷ 66.3 = 9.2 months.
    const r = unitEconomics(base);
    expect(r.result.ltv).toBeCloseTo(1657.5);
    expect(r.result.ltvCac).toBeCloseTo(2.717, 2);
    expect(r.result.paybackMonths).toBeCloseTo(9.2, 1);
    expect(r.verdict).toBe('consistent');
  });

  it('backsolves the churn a claimed LTV:CAC needs', () => {
    // churn = 66.3 ÷ (9.1 × 610) = 1.194%.
    const r = unitEconomics({ ...base, claimedLtvCac: 9.1 });
    expect(r.verdict).toBe('inconsistent');
    const churn = r.implied.find((x) => x.key === 'implied_churn_monthly');
    expect(churn?.value).toBeCloseTo(0.01194, 4);
    expect(churn?.deckValue).toBe(0.04);
  });

  it('recognises LTV computed without gross margin', () => {
    // 85 ÷ 0.04 = 2125.
    const r = unitEconomics({ ...base, claimedLtv: 2125 });
    expect(r.verdict).toBe('inconsistent');
    expect(r.explanation).toMatch(/without gross margin/);
  });

  it('flags a payback claim off by more than a month', () => {
    expect(unitEconomics({ ...base, claimedPaybackMonths: 4 }).verdict).toBe('inconsistent');
    expect(unitEconomics({ ...base, claimedPaybackMonths: 9 }).verdict).toBe('consistent');
  });

  it('rejects churn of 0 or 100%', () => {
    expect(unitEconomics({ ...base, churnMonthly: 0 }).verdict).toBe('unverifiable');
    expect(unitEconomics({ ...base, churnMonthly: 1 }).verdict).toBe('unverifiable');
  });
});

describe('runway', () => {
  it('recomputes months and the burn a claim needs', () => {
    // $2.1M ÷ $150K = 14 months; 24 months needs $87.5K/month.
    const r = runway({ cash: 2.1e6, monthlyNetBurn: 150e3, claimedMonths: 24 });
    expect(r.result.months).toBeCloseTo(14);
    expect(r.verdict).toBe('inconsistent');
    expect(r.implied[0]?.value).toBeCloseTo(87_500);
    expect(runway({ cash: 2.1e6, monthlyNetBurn: -150e3, claimedMonths: 14 }).verdict).toBe('consistent');
    expect(runway({ cash: 2.1e6, monthlyNetBurn: 150e3, claimedMonths: 15 }).verdict).toBe('consistent'); // within 1 month
  });
});

describe('revenue_math', () => {
  it('flags ARR vs MRR × 12 beyond the 2% band', () => {
    // $96K × 12 = $1.152M vs $1.2M: 4.2% apart.
    const r = revenueMath({ mrr: 96e3, arr: 1.2e6 });
    expect(r.verdict).toBe('inconsistent');
    expect(r.gap).toBeCloseTo(0.0417, 3);
    expect(revenueMath({ mrr: 100e3, arr: 1.2e6 }).verdict).toBe('consistent');
    expect(revenueMath({ mrr: 99e3, arr: 1.2e6 }).verdict).toBe('consistent'); // 1.0% apart
  });

  it('checks users × conversion × price and backsolves conversion', () => {
    // 50,000 × 4% × $10 = $20K/month vs claimed $30K → needs 6% conversion.
    const r = revenueMath({ users: 50_000, conversion: 0.04, priceMonthly: 10, claimedMonthlyRevenue: 30_000 });
    expect(r.verdict).toBe('inconsistent');
    expect(r.implied[0]?.value).toBeCloseTo(0.06);
  });

  it('is unverifiable with too little input', () => {
    expect(revenueMath({ mrr: 1 }).verdict).toBe('unverifiable');
  });
});

describe('share_sum', () => {
  it('flags use of funds that does not sum to 100%', () => {
    expect(shareSum({ label: 'Use of funds', parts: [0.4, 0.35, 0.25, 0.1] }).verdict).toBe('inconsistent');
    expect(shareSum({ label: 'Use of funds', parts: [0.5, 0.3, 0.2] }).verdict).toBe('consistent');
    expect(shareSum({ label: 'Use of funds', parts: [0.333, 0.333, 0.333] }).verdict).toBe('consistent'); // 99.9%, rounding
  });
});

describe('projection_shape', () => {
  it('flags a hockey stick after the first year but forgives a big first jump', () => {
    expect(projectionShape({ values: [1e6, 3e6, 10e6, 40e6] }).verdict).toBe('aggressive'); // 4× in Y4
    expect(projectionShape({ values: [1e6, 4e6, 8e6, 16e6] }).verdict).toBe('consistent');
    const r = projectionShape({ values: [1e6, 2e6, 4e6] });
    expect(r.implied[0]?.value).toBeCloseTo(1.0); // doubling each year
  });
});

describe('bottom_up_market with a written multiplication', () => {
  it('holds a stated product to rounding, not the 3× estimate band', () => {
    // 214,000 × $2,220 = $475.08M, the slide says $575M (21% off).
    const r = bottomUpMarket({ customers: 214_000, price: 2220, perYear: 1, claimedMarket: 575e6, explicitProduct: true });
    expect(r.verdict).toBe('inconsistent');
    expect(r.explanation).toMatch(/own multiplication/);
    expect(bottomUpMarket({ customers: 214_000, price: 2220, perYear: 1, claimedMarket: 575e6 }).verdict).toBe('consistent');
    expect(bottomUpMarket({ customers: 214_000, price: 2220, perYear: 1, claimedMarket: 475e6, explicitProduct: true }).verdict).toBe('consistent');
  });
});
