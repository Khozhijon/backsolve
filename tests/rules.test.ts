import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { runRules } from '../src/audit/rules';
import { assignSeverity } from '../src/audit/severity';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import { ClaimSchema, type Claim, type VerifiedClaim } from '../src/schema/claim';
import type { Finding } from '../src/schema/finding';
import { verifyClaim } from '../src/verify/quote';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

let k = 0;
const c = (page: number, quote: string, metric: string, value: number | null, unit: Claim['unit'], over: Partial<Claim> = {}): Claim =>
  ClaimSchema.parse({ id: `t${++k}`, page, quote, statement: quote, kind: 'other', metric, value, unit, period: null, source: null, from: 'text', ...over });

/** What a careful Reader returns for the dev deck "platewren" (hand-written, quotes copied from the PDF). */
const platewrenClaims = (): Claim[] => [
  c(1, '$2.1M ARR', 'arr', 2.1e6, 'usd'),
  c(7, 'MRR $142K', 'mrr', 142e3, 'usd', { period: 'Oct 2026' }),
  c(8, '$185 / month', 'arpu_monthly', 185, 'usd'),
  c(8, '62%', 'gross_margin', 62, 'percent'),
  c(8, '2.5%', 'churn_monthly', 2.5, 'percent'),
  c(8, '$1,150', 'cac', 1150, 'usd'),
  c(8, '$7,400', 'ltv', 7400, 'usd'),
  c(8, '6.4x', 'ltv_cac', 6.4, 'multiple'),
  c(8, '10 months', 'payback_months', 10, 'months'),
  c(10, '58%', 'gross_margin', 58, 'percent', { period: '2025A' }),
  c(10, '66%', 'gross_margin', 66, 'percent', { period: '2027E' }),
  c(10, '$0.49M', 'revenue', 0.49e6, 'usd', { period: '2025A' }),
  c(10, '$1.4M', 'revenue', 1.4e6, 'usd', { period: '2026E' }),
  c(10, '$3.6M', 'revenue', 3.6e6, 'usd', { period: '2027E' }),
  c(10, '$7.9M', 'revenue', 7.9e6, 'usd', { period: '2028E' }),
  c(10, 'Cash on hand (Oct 31, 2026): $1.9M', 'cash', 1.9e6, 'usd'),
  c(10, 'Net burn: $210K / month', 'burn_monthly', 210e3, 'usd'),
  c(10, 'Runway: 14 months', 'runway_months', 14, 'months'),
  c(12, 'Raising $4.0M seed', 'raise_amount', 4e6, 'usd'),
  c(12, 'Product and engineering 45% ($1.8M)', 'use_of_funds_share', 45, 'percent'),
  c(12, 'Go-to-market 30% ($1.2M)', 'use_of_funds_share', 30, 'percent'),
  c(12, 'Advance capital reserve 15% ($600K)', 'use_of_funds_share', 15, 'percent'),
  c(12, 'G&A and compliance 15% ($600K)', 'use_of_funds_share', 15, 'percent'),
];

async function verified(slug: string, claims: Claim[]): Promise<VerifiedClaim[]> {
  const bytes = new Uint8Array(readFileSync(new URL(`../fixtures/decks/${slug}/deck.pdf`, import.meta.url)));
  const { deck } = await readDeck(pdfjs as unknown as PdfJsLike, bytes, slug);
  return claims.map((cl) => ({ ...cl, verification: verifyClaim(cl, deck.pages) }));
}

describe('assignSeverity', () => {
  it('keeps HIGH for code-proven, grounded findings only', () => {
    expect(assignSeverity({ origin: 'rules', category: 'runway', verdict: 'inconsistent', grounded: true })).toBe('high');
    expect(assignSeverity({ origin: 'auditor', category: 'runway', verdict: 'inconsistent', grounded: true })).toBe('high');
    expect(assignSeverity({ origin: 'auditor', category: 'runway', verdict: 'inconsistent', grounded: false })).toBe('medium');
    expect(assignSeverity({ origin: 'auditor', category: 'growth', verdict: 'flag', grounded: false })).toBe('medium');
    expect(assignSeverity({ origin: 'rules', category: 'projection_aggressive', verdict: 'aggressive', grounded: true })).toBe('medium');
    expect(assignSeverity({ origin: 'rules', category: 'unsourced', verdict: 'flag', grounded: true })).toBe('low');
    expect(assignSeverity({ origin: 'hidden_text', category: 'hidden_text', verdict: 'flag', grounded: true, detectorSeverity: 'high' })).toBe('high');
  });
});

describe('runRules on the platewren dev deck', () => {
  it('every hand-written claim verifies against the real PDF', async () => {
    const v = await verified('platewren', platewrenClaims());
    expect(v.filter((x) => x.verification.status === 'rejected').map((x) => x.quote)).toEqual([]);
  });

  it('reports a use-of-funds error once when the shares and the dollar amounts both show it', async () => {
    const claims = [...platewrenClaims(), c(12, '$1.8M', 'use_of_funds_amount', 1.8e6, 'usd'), c(12, '$1.2M', 'use_of_funds_amount', 1.2e6, 'usd'), c(12, '$600K', 'use_of_funds_amount', 600e3, 'usd'), c(12, '$600K', 'use_of_funds_amount', 600e3, 'usd')];
    const out = runRules(await verified('platewren', claims), { asOfYear: 2026 });
    expect(out.findings.filter((f) => f.tool === 'share_sum')).toHaveLength(1);
  });

  it('flags "25% month-over-month" when the dated series on the slides only grows that fast per quarter', async () => {
    const series = [['$58K', 58e3, 'Oct 2025'], ['$74K', 74e3, 'Jan 2026'], ['$93K', 93e3, 'Apr 2026'], ['$118K', 118e3, 'Jul 2026']] as const;
    const claims = [...platewrenClaims(), ...series.map(([q, v, period]) => c(7, q, 'mrr', v, 'usd', { period })), c(7, '25% month-over-month growth', 'growth_mom', 25, 'percent')];
    const out = runRules(await verified('platewren', claims), { asOfYear: 2026 });
    const growth = out.findings.find((f) => f.tool === 'growth_rate');
    expect(growth).toMatchObject({ category: 'growth', severity: 'high', pages: [7] });
    expect(growth?.explanation).toMatch(/7\.7%/);
    // A true monthly claim on the same series stays quiet.
    const honest = [...claims.slice(0, -1), c(7, '25% month-over-month growth', 'growth_mom', 7.7, 'percent')];
    const quiet = runRules(await verified('platewren', honest), { asOfYear: 2026 });
    expect(quiet.findings.find((f) => f.tool === 'growth_rate')).toBeUndefined();
  });

  it('checks a market size the slide multiplies out, from the quote alone', async () => {
    const sam = c(4, '214,000 independent restaurants in our 12 metros × $2,220 annual ARPU = $575M', 'sam', 575e6, 'usd');
    const som = c(4, '10,700 restaurants (5% of metro independents) × $2,220 = $24M by 2030', 'som', 24e6, 'usd');
    const out = runRules(await verified('platewren', [sam, som]), { asOfYear: 2026 });
    const wrong = out.findings.filter((f) => f.tool === 'bottom_up_market');
    // P6: 214,000 × $2,220 = $475M, not $575M. The $24M line next to it is ordinary rounding and stays quiet.
    expect(wrong).toHaveLength(1);
    expect(wrong[0]).toMatchObject({ category: 'bottom_up_market', severity: 'high', pages: [4], claimIds: [sam.id] });
    expect(wrong[0]!.explanation).toMatch(/\$475/);
    expect(out.passed.filter((p) => p.result.tool === 'bottom_up_market')).toHaveLength(1);
  });

  it('does not add a "Total" row into the use of funds', () => {
    const v = (cl: Claim): VerifiedClaim => ({ ...cl, verification: { status: 'exact', page: cl.page } });
    const rows = [['Product 60% $3.6M', 60, 3.6e6], ['Marketing 40% $2.4M', 40, 2.4e6], ['Total 100% $6.0M', 100, 6e6]] as const;
    const claims = [
      v(c(12, 'Raising $6.0M', 'raise_amount', 6e6, 'usd')),
      ...rows.flatMap(([q, share, amount]) => [v(c(12, q, 'use_of_funds_share', share, 'percent')), v(c(12, q, 'use_of_funds_amount', amount, 'usd'))]),
    ];
    expect(runRules(claims, { asOfYear: 2026 }).findings).toEqual([]);
  });

  it('reads the equation from the slide when the Reader quotes only the figures', async () => {
    // The quotes the deployed site got from the model on 2 Dec: no quote carries the multiplication.
    const claims = await verified('platewren', [c(4, '$4.2B', 'tam', 4.2e9, 'usd'), c(4, '$575M', 'sam', 575e6, 'usd'), c(4, '$24M', 'som', 24e6, 'usd')]);
    const bytes = new Uint8Array(readFileSync(new URL('../fixtures/decks/platewren/deck.pdf', import.meta.url)));
    const { deck } = await readDeck(pdfjs as unknown as PdfJsLike, bytes, 'platewren');
    const out = runRules(claims, { asOfYear: 2026, pages: deck.pages });
    expect(out.findings.filter((f) => f.tool === 'bottom_up_market')).toMatchObject([{ pages: [4], claimIds: [claims[1]!.id] }]);
    expect(out.passed.filter((p) => p.result.tool === 'bottom_up_market').map((p) => p.claimIds)).toEqual([[claims[2]!.id]]);
  });

  it('finds the planted ARR/MRR, LTV, runway and use-of-funds errors as HIGH', async () => {
    const out = runRules(await verified('platewren', platewrenClaims()), { asOfYear: 2026 });
    const byTool: Record<string, Finding | undefined> = Object.fromEntries(out.findings.filter((f) => f.tool).map((f) => [f.tool, f]));
    // P1: $142K × 12 = $1.704M vs $2.1M ARR, p.1 vs p.7.
    expect(byTool.revenue_math).toMatchObject({ category: 'cross_slide_conflict', severity: 'high', pages: [1, 7] });
    // P2: LTV without gross margin: 185 ÷ 2.5% = $7,400; with 62% it is $4,588 and 4.0×.
    expect(byTool.unit_economics?.severity).toBe('high');
    expect(byTool.unit_economics?.explanation).toMatch(/without gross margin/);
    expect(byTool.unit_economics?.implied.find((i) => i.key === 'implied_churn_monthly')?.value).toBeCloseTo((185 * 0.62) / (6.4 * 1150), 4);
    // P3: $1.9M ÷ $210K = 9.0 months, not 14.
    expect(byTool.runway?.severity).toBe('high');
    expect(byTool.runway?.explanation).toMatch(/9\.0/);
    // P4: 45 + 30 + 15 + 15 = 105%.
    expect(byTool.share_sum?.explanation).toMatch(/105\.0%/);
  });

  it('uses the slide-8 gross margin, not the per-year ones on p.10', async () => {
    const out = runRules(await verified('platewren', platewrenClaims()), { asOfYear: 2026 });
    expect(out.ambiguous).not.toContain('gross_margin');
    const ue = out.findings.find((f) => f.tool === 'unit_economics')!;
    expect(ue.working[0]).toMatch(/62%/);
  });

  it('checks the forecast shape from yearly revenue and lets it pass (≤3× after year one)', async () => {
    const out = runRules(await verified('platewren', platewrenClaims()), { asOfYear: 2026 });
    const shape = out.runs.find((r) => r.result.tool === 'projection_shape');
    expect(shape?.result.verdict).toBe('consistent'); // 2.9×, 2.6×, 2.2×
    expect(out.passed.some((p) => p.result.tool === 'projection_shape')).toBe(true);
  });

  it('flags nothing when the numbers agree', async () => {
    const clean = [
      c(8, '$185 / month', 'arpu_monthly', 185, 'usd'),
      c(8, '62%', 'gross_margin', 62, 'percent'),
      c(8, '2.5%', 'churn_monthly', 2.5, 'percent'),
      c(8, '$1,150', 'cac', 1150, 'usd'),
    ];
    const out = runRules(await verified('platewren', clean), { asOfYear: 2026 });
    expect(out.findings).toEqual([]);
    expect(out.passed.map((p) => p.result.tool)).toEqual(['unit_economics']);
  });
});

describe('runRules edge cases', () => {
  const v = (cl: Claim, page = cl.page): VerifiedClaim => ({ ...cl, verification: { status: 'exact', page } });

  it('skips an ambiguous metric instead of guessing', () => {
    const out = runRules([
      v(c(3, 'ARR $1.2M', 'arr', 1.2e6, 'usd')),
      v(c(5, 'ARR $1.6M', 'arr', 1.6e6, 'usd')),
      v(c(7, 'MRR $100K', 'mrr', 100e3, 'usd')),
    ]);
    expect(out.ambiguous).toContain('arr');
    expect(out.runs.some((r) => r.result.tool === 'revenue_math')).toBe(false);
    expect(out.findings.some((f) => f.category === 'cross_slide_conflict' && f.origin === 'consistency')).toBe(true);
  });

  it('flags an inverted market funnel and unsourced market sizes', () => {
    const out = runRules([
      v(c(4, 'TAM $3.1B', 'tam', 3.1e9, 'usd', { source: 'Fictional Research 2026' })),
      v(c(4, 'SAM $3.64B', 'sam', 3.64e9, 'usd')),
    ]);
    expect(out.findings.find((f) => f.category === 'market_funnel')?.severity).toBe('high');
    const uns = out.findings.find((f) => f.category === 'unsourced');
    expect(uns?.severity).toBe('low');
    expect(uns?.claimIds).toHaveLength(1);
  });
});
