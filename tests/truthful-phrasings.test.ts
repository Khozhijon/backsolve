import { describe, expect, it } from 'vitest';
import { runRules } from '../src/audit/rules';
import { buildPageText } from '../src/ingest/layout';
import type { PageText } from '../src/ingest/types';
import { ClaimSchema, type Claim, type VerifiedClaim } from '../src/schema/claim';

/**
 * Truthful slides, worded the way founders word them. Every row is made up and every row is right, so the code
 * checks must say nothing at all: no serious finding, no "to check", no note.
 */

let k = 0;
type Row = [page: number, quote: string, metric: string, value: number, unit?: Claim['unit'], period?: string];
const vc = ([p, quote, metric, value, unit = 'usd', period]: Row): VerifiedClaim => ({
  ...ClaimSchema.parse({ id: `t${++k}`, page: p, quote, statement: quote, kind: 'other', metric, value, unit, period: period ?? null, source: 'x', from: 'text' }),
  verification: { status: 'exact', page: p },
});

const page = (n: number, ...lines: string[]): PageText =>
  buildPageText(
    n,
    lines.map((str, i) => ({ str, transform: [14, 0, 0, 14, 40, 500 - i * 30], width: str.length * 7, height: 14 })),
    { view: [0, 0, 960, 540] },
  );

/** One slide per page number, holding that page's quotes as its lines. */
const slidesOf = (rows: Row[]): PageText[] =>
  [...new Set(rows.map((r) => r[0]))].map((n) => page(n, ...new Set(rows.filter((r) => r[0] === n).map((r) => r[1]))));

const findingsFor = (rows: Row[]) => runRules(rows.map(vc), { asOfYear: 2026, pages: slidesOf(rows) }).findings.map((f) => `${f.severity}: ${f.title}: ${f.explanation}`);

const runwayRows = (runway: string, months: number, cash = 3e6, burn = 125e3, unit: Claim['unit'] = 'months'): Row[] => [
  [5, `Cash in bank: $${cash / 1e6}M`, 'cash', cash],
  [5, `Net burn: $${burn / 1e3}K a month`, 'burn_monthly', burn],
  [5, runway, 'runway_months', months, unit],
];

/** ARPU $200 a month, 70% margin, 2% monthly churn: LTV $7,000. */
const base: Row[] = [
  [6, 'ARPU $200 / month', 'arpu_monthly', 200],
  [6, 'Gross margin 70%', 'gross_margin', 70, 'percent'],
  [6, 'Monthly churn 2%', 'churn_monthly', 2, 'percent'],
];
const unit = (...rows: Row[]): Row[] => [...base, ...rows];
const cac = (value: number): Row => [6, `CAC $${value.toLocaleString('en-US')}`, 'cac', value];

const series = (claim: Row, from = 1e6, to = 3.5e6): Row[] => [
  [3, `$${from / 1e6}M revenue in 2024`, 'revenue', from, 'usd', '2024'],
  [3, `$${to / 1e6}M revenue in 2025`, 'revenue', to, 'usd', '2025'],
  claim,
];

const TABLE: Record<string, Row[]> = {
  // Runway: "+", ">", "at least", "~", ranges, and a claim shorter than the math.
  '"18+ months of runway" with 24': runwayRows('18+ months of runway', 18),
  '"At least 18 months of runway" with 24': runwayRows('At least 18 months of runway', 18),
  '"16-18 months of runway" with 24': runwayRows('16-18 months of runway', 16),
  '"~18 months of runway" with 18.4': runwayRows('~18 months of runway', 18, 2.3e6),
  '"Over 20 months of runway" with 24': runwayRows('Over 20 months of runway', 20),
  '"Runway: 18 months, including planned hires" with 24': runwayRows('Runway: 18 months, including planned hires', 18),
  '"18-24 months of runway" with 20': runwayRows('18-24 months of runway', 18, 2.5e6),
  '"1.5 years of runway" with 20 months': runwayRows('1.5 years of runway', 1.5, 2e6, 100e3, 'years'),
  '"Runway of 2 years" with 24 months': runwayRows('Runway of 2 years', 2, 3e6, 125e3, 'years'),
  'quarterly burn': [
    [5, 'Cash in bank: $1.2M', 'cash', 1.2e6],
    [5, 'Burn: $300K per quarter', 'burn_monthly', 300e3],
    [5, '12 months of runway', 'runway_months', 12, 'months'],
  ],
  'annual burn': [
    [5, 'Cash in bank: $1.2M', 'cash', 1.2e6],
    [5, 'Annual burn of $1.2M', 'burn_monthly', 1.2e6],
    [5, '12 months of runway', 'runway_months', 12, 'months'],
  ],
  'burn "under $125K"': [
    [5, 'Cash in bank: $3M', 'cash', 3e6],
    [5, 'Net burn under $125K a month', 'burn_monthly', 125e3],
    [5, 'Over 24 months of runway', 'runway_months', 24, 'months'],
  ],
  'gross burn with revenue, runway net of revenue': [
    [5, 'MRR $80K', 'mrr', 80e3],
    [5, 'Cash in bank: $2.4M', 'cash', 2.4e6],
    [5, 'Monthly gross burn $200K', 'burn_monthly', 200e3],
    [5, '20 months of runway (net of revenue)', 'runway_months', 20, 'months'],
  ],
  'cash-flow positive with a negative burn': [
    [5, 'Cash in bank: $500K', 'cash', 500e3],
    [5, 'Cash-flow positive: net burn -$20K a month', 'burn_monthly', -20e3],
    [5, '36 months of runway', 'runway_months', 36, 'months'],
  ],

  // ARR against MRR.
  '"ARR: $2M+" over MRR $210K': [[2, 'MRR $210K', 'mrr', 210e3], [2, 'ARR: $2M+', 'arr', 2e6]],
  '"ARR over $2M"': [[2, 'MRR $210K', 'mrr', 210e3], [2, 'ARR over $2M', 'arr', 2e6]],
  '">$2M ARR"': [[2, 'MRR $210K', 'mrr', 210e3], [2, '>$2M ARR', 'arr', 2e6]],
  '"more than $2M ARR"': [[2, 'MRR $210K', 'mrr', 210e3], [2, 'more than $2M ARR', 'arr', 2e6]],
  '"~$1.3M ARR" over MRR $100K': [[2, 'MRR $100K', 'mrr', 100e3], [2, '~$1.3M ARR', 'arr', 1.3e6]],
  '"ARR $1.1-1.3M"': [[2, 'MRR $100K', 'mrr', 100e3], [2, 'ARR $1.1-1.3M', 'arr', 1.1e6]],

  // LTV, LTV:CAC and payback.
  '"LTV:CAC 3x+" (true 4.2x)': unit([6, 'LTV $4,200', 'ltv', 4200], cac(1000), [6, 'LTV:CAC 3x+', 'ltv_cac', 3, 'multiple']).filter((r) => r[1] !== 'ARPU $200 / month' && !/margin|churn/.test(r[1])),
  '"LTV:CAC >5x" (true 7x)': unit(cac(1000), [6, 'LTV:CAC >5x', 'ltv_cac', 5, 'multiple']),
  '"LTV:CAC over 6x" (true 7x)': unit(cac(1000), [6, 'LTV:CAC over 6x', 'ltv_cac', 6, 'multiple']),
  '"LTV:CAC ~7.5x" (true 7x)': unit(cac(1000), [6, 'LTV:CAC ~7.5x', 'ltv_cac', 7.5, 'multiple']),
  '"LTV $6K+" (true $7,000)': unit([6, 'LTV $6K+', 'ltv', 6000]),
  '"Payback under 12 months" (true 7.1)': unit(cac(1000), [6, 'Payback under 12 months', 'payback_months', 12, 'months']),
  '"CAC payback: <12 months"': unit(cac(1000), [6, 'CAC payback: <12 months', 'payback_months', 12, 'months']),
  '"payback within 14 months incl. onboarding ramp" (true 10)': unit(cac(1400), [6, 'CAC payback within 14 months incl. onboarding ramp', 'payback_months', 14, 'months']),
  '"Payback: 1 year" (true 12 months)': unit(cac(1680), [6, 'Payback: 1 year', 'payback_months', 1, 'years']),
  'churn "<2%" with a higher LTV': [
    [6, 'ARPU $200 / month', 'arpu_monthly', 200],
    [6, 'Gross margin 70%', 'gross_margin', 70, 'percent'],
    [6, 'Monthly churn <2%', 'churn_monthly', 2, 'percent'],
    [6, 'LTV $9,000', 'ltv', 9000],
  ],
  'an LTV with a margin the deck does not print': [
    [6, 'ARPU $100 / month', 'arpu_monthly', 100],
    [6, 'Monthly churn 2%', 'churn_monthly', 2, 'percent'],
    [6, 'LTV $3,500', 'ltv', 3500],
  ],
  'a cautious payback with no margin printed': [
    [6, 'ARPU $100 / month', 'arpu_monthly', 100],
    [6, 'Monthly churn 2%', 'churn_monthly', 2, 'percent'],
    [6, 'CAC $1,000', 'cac', 1000],
    [6, 'CAC payback 14 months', 'payback_months', 14, 'months'],
  ],

  // Markets.
  '"214,000 × $2,900 = $500M+"': [[4, '214,000 restaurants × $2,900 = $500M+', 'sam', 500e6]],
  '"$4 B" TAM over a "$900 M" SAM': [[4, 'TAM $4 B', 'tam', 4e9], [4, 'SAM $900 M', 'sam', 900e6]],
  '"€2,5B" TAM over a "€900 M" SAM': [[4, 'TAM €2,5B', 'tam', 2.5e9, 'eur'], [4, 'SAM €900 M', 'sam', 900e6, 'eur']],

  // Yearly growth.
  '"3x+ YoY revenue growth" with 3.5x': series([3, '3x+ YoY revenue growth', 'growth_yoy', 3, 'multiple']),
  '"Revenue up over 100% YoY" with 150%': series([3, 'Revenue up over 100% YoY', 'growth_yoy', 100, 'percent'], 1e6, 2.5e6),
  '"40% YoY revenue growth" with 50%': series([3, '40% YoY revenue growth', 'growth_yoy', 40, 'percent'], 1e6, 1.5e6),
  '"3x YoY" about the market, not the company': series([3, 'The market is growing 200% YoY', 'growth_yoy', 200, 'percent'], 1e6, 1.5e6),

  // Two slides that speak of different things.
  'US and global TAM': [[2, 'US TAM $4B', 'tam', 4e9], [9, 'Global TAM $19B', 'tam', 19e9]],
  'software and hardware margin': [[2, 'Software gross margin 82%', 'gross_margin', 82, 'percent'], [9, 'Hardware gross margin 35%', 'gross_margin', 35, 'percent']],
  'SMB and enterprise price': [[2, 'SMB plan $99 a month', 'price_monthly', 99], [9, 'Enterprise plan $499 a month', 'price_monthly', 499]],
  'Starter and Pro price': [[2, 'Starter: $29 a month', 'price_monthly', 29], [9, 'Pro: $99 a month', 'price_monthly', 99]],
  'paid and blended CAC': [[2, 'Paid CAC $900', 'cac', 900], [9, 'Blended CAC $350', 'cac', 350]],
  'organic and paid CAC': [[2, 'Organic CAC $120', 'cac', 120], [9, 'Paid CAC $900', 'cac', 900]],
  'all customers and those in Texas': [[2, '1,200 customers', 'customer_count', 1200, 'count'], [9, '700 customers in Texas', 'customer_count', 700, 'count']],
  'margin today and at scale': [[2, 'Gross margin 60% today', 'gross_margin', 60, 'percent'], [9, 'Gross margin 80% at scale', 'gross_margin', 80, 'percent']],
  'staff now and after hiring': [[2, 'A team of 12', 'headcount', 12, 'count'], [9, 'Hire to 25', 'headcount', 25, 'count']],
  'MRR now and at break-even': [[2, 'MRR $40K', 'mrr', 40e3], [9, 'Break-even at $90K MRR', 'mrr', 90e3]],
  'US ARR against all MRR': [[2, 'US ARR $1.2M', 'arr', 1.2e6], [7, 'MRR $140K', 'mrr', 140e3]],

  // Use of funds.
  'a line with "including" in its name': [
    [11, 'Product 50%', 'use_of_funds_share', 50, 'percent'],
    [11, 'Sales 30%', 'use_of_funds_share', 30, 'percent'],
    [11, 'Operations including legal 20%', 'use_of_funds_share', 20, 'percent'],
  ],
  'a part in brackets': [
    [11, 'Product 60% (including AI 20%)', 'use_of_funds_share', 60, 'percent'],
    [11, 'Product 60% (including AI 20%)', 'use_of_funds_share', 20, 'percent'],
    [11, 'Sales 40%', 'use_of_funds_share', 40, 'percent'],
  ],
  'an "including" sub-line of its own': [
    [11, 'Product 60%', 'use_of_funds_share', 60, 'percent'],
    [11, 'including AI research 20%', 'use_of_funds_share', 20, 'percent'],
    [11, 'Sales 40%', 'use_of_funds_share', 40, 'percent'],
  ],
};

describe('truthful phrasings get no finding', () => {
  it.each(Object.entries(TABLE))('%s', (_name, rows) => {
    expect(findingsFor(rows)).toEqual([]);
  });

  it('an indented sub-line is part of the line above', () => {
    const lines = ['Product 60%', 'AI research 20%', 'Sales 40%'];
    const slide = buildPageText(
      11,
      lines.map((str, i) => ({ str, transform: [14, 0, 0, 14, i === 1 ? 72 : 40, 500 - i * 30], width: str.length * 7, height: 14 })),
      { view: [0, 0, 960, 540] },
    );
    const claims = lines.map((l, i) => vc([11, l, 'use_of_funds_share', [60, 20, 40][i]!, 'percent']));
    expect(runRules(claims, { asOfYear: 2026, pages: [slide] }).findings).toEqual([]);
  });
});
