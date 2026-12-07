import type { VerifiedClaim } from '../schema/claim';
import type { Finding, FindingCategory } from '../schema/finding';
import {
  bottomUpMarket,
  CONSISTENCY_BAND,
  fmtUsd,
  marketFunnel,
  projectionShape,
  revenueMath,
  runway,
  shareSum,
  growthRate,
  ltvCacRatio,
  unitEconomics,
  writtenProduct,
  type ToolResult,
} from '../tools/calculators';
import { claimMetric, findConflicts, metricName } from '../verify/consistency';
import { parseWrittenProduct, writtenChainsOnPage, writtenEquationsOnPage } from '../verify/equation';
import { normaliseClaim, type TypedValue } from '../verify/normalise';
import { valuesClose } from '../verify/quote';
import { assignSeverity } from './severity';

/**
 * Rules pass (deterministic, before the Auditor): runs every calculator whose
 * inputs can be picked by metric key without judgement. If a metric has two
 * different values, it is ambiguous: the rules pass skips it (the consistency
 * check reports the conflict) and leaves the pairing to the Auditor.
 */

export interface TypedClaim {
  claim: VerifiedClaim;
  t: TypedValue;
  metric: string;
}

export interface ToolRun {
  result: ToolResult;
  claimIds: string[];
  pages: number[];
  category: FindingCategory;
}

export interface RulesOutput {
  findings: Finding[];
  /** Checks that ran and passed (feed the clean-deck card and "what was checked"). */
  passed: ToolRun[];
  /** Metrics skipped because the deck gives more than one value. */
  ambiguous: string[];
  runs: ToolRun[];
}

const STATUS_RANK = { exact: 0, fuzzy: 1, visual: 2, rejected: 3 } as const;

export function typedClaims(claims: VerifiedClaim[]): TypedClaim[] {
  return claims
    .filter((c) => c.verification.status !== 'rejected')
    .map((claim) => ({ claim, t: normaliseClaim(claim), metric: claimMetric(claim) }))
    .filter((x): x is TypedClaim => x.t !== null)
    .sort((a, b) => STATUS_RANK[a.claim.verification.status] - STATUS_RANK[b.claim.verification.status]);
}

class Picker {
  readonly ambiguous = new Set<string>();
  private readonly byMetric = new Map<string, TypedClaim[]>();

  constructor(tcs: TypedClaim[]) {
    for (const tc of tcs) {
      const list = this.byMetric.get(tc.metric) ?? [];
      list.push(tc);
      this.byMetric.set(tc.metric, list);
    }
  }

  all(metric: string): TypedClaim[] {
    return this.byMetric.get(metric) ?? [];
  }

  /**
   * The single value for a metric, or undefined if absent or ambiguous.
   * When a metric repeats (gross margin per forecast year on another slide),
   * values on `nearPages` win, then values with no year attached.
   */
  one(metric: string, unit?: TypedValue['unit'], nearPages: number[] = []): TypedClaim | undefined {
    let list = this.all(metric).filter((tc) => !unit || tc.t.unit === unit);
    if (list.length === 0) return undefined;
    const near = list.filter((tc) => nearPages.includes(tc.claim.verification.page));
    if (near.length) list = near;
    else {
      const undated = list.filter((tc) => !tc.t.period?.year);
      if (undated.length) list = undated;
      else {
        // A dated series (MRR by quarter): the latest period is the current value.
        const latest = Math.max(...list.map((tc) => periodKey(tc.t)));
        list = list.filter((tc) => periodKey(tc.t) === latest);
      }
    }
    const first = list[0]!;
    const agree = list.every((tc) => {
      const d = Math.max(Math.abs(tc.t.value), Math.abs(first.t.value));
      return d === 0 || Math.abs(tc.t.value - first.t.value) / d <= CONSISTENCY_BAND;
    });
    if (!agree) {
      this.ambiguous.add(metric);
      return undefined;
    }
    return first;
  }
}

/** Sortable key for a period: year, then month (quarter and half map to their last month). */
function periodKey(t: TypedValue): number {
  const p = t.period;
  if (!p?.year) return 0;
  const month = p.month ?? (p.quarter ? p.quarter * 3 : p.half ? p.half * 6 : 12);
  return p.year * 100 + month;
}

const MONEY = new Set(['usd', 'eur', 'gbp']);
const isMoney = (tc?: TypedClaim) => tc !== undefined && MONEY.has(tc.t.unit);
const sameCurrency = (...tcs: Array<TypedClaim | undefined>) => {
  const units = new Set(tcs.filter((x): x is TypedClaim => !!x && MONEY.has(x.t.unit)).map((x) => x.t.unit));
  return units.size <= 1;
};

function run(result: ToolResult, used: Array<TypedClaim | undefined>, category: FindingCategory): ToolRun {
  const tcs = used.filter((x): x is TypedClaim => x !== undefined);
  return { result, claimIds: tcs.map((x) => x.claim.id), pages: [...new Set(tcs.map((x) => x.claim.verification.page))].sort((a, b) => a - b), category };
}

export interface RulesOptions {
  /** Year the deck speaks from (for "SOM by 2030" horizons). Defaults to the current year. */
  asOfYear?: number;
  /** Slide texts, for equations a slide writes out that no single quote carries whole. */
  pages?: ReadonlyArray<{ page: number; text: string }>;
}

export function runRules(claims: VerifiedClaim[], opts: RulesOptions = {}): RulesOutput {
  const asOfYear = opts.asOfYear ?? new Date().getFullYear();
  const tcs = typedClaims(claims);
  const pick = new Picker(tcs);
  const runs: ToolRun[] = [];

  // ARR vs MRR × 12.
  const arr = pick.one('arr');
  const mrr = pick.one('mrr');
  if (isMoney(arr) && isMoney(mrr) && sameCurrency(arr, mrr)) {
    const r = revenueMath({ mrr: mrr!.t.value, arr: arr!.t.value });
    const pages = new Set([arr!.claim.verification.page, mrr!.claim.verification.page]);
    runs.push(run(r, [arr, mrr], pages.size > 1 ? 'cross_slide_conflict' : 'arithmetic'));
  }

  // "N% month-over-month" against a dated monthly series on the deck (a quarterly chart is the usual trap).
  const mom = pick.all('growth_mom').find((tc) => tc.t.unit === 'ratio');
  if (mom) {
    for (const metric of ['mrr', 'revenue_monthly']) {
      const points = new Map<number, TypedClaim>();
      for (const tc of pick.all(metric)) {
        const p = tc.t.period;
        if (isMoney(tc) && p?.year && (p.month || p.quarter) && !points.has(periodKey(tc.t))) points.set(periodKey(tc.t), tc);
      }
      if (points.size < 3) continue;
      const keys = [...points.keys()].sort((a, b) => a - b);
      const first = points.get(keys[0]!)!;
      const last = points.get(keys[keys.length - 1]!)!;
      const monthIndex = (k: number) => Math.floor(k / 100) * 12 + (k % 100);
      const months = monthIndex(keys[keys.length - 1]!) - monthIndex(keys[0]!);
      if (!sameCurrency(first, last)) continue;
      runs.push(run(growthRate({ start: first.t.value, end: last.t.value, periods: months, periodUnit: 'month', claimedRate: mom.t.value }), [first, last, mom], 'growth'));
      break;
    }
  }

  // LTV, LTV:CAC, payback. In the deck's own period: monthly ARPU and churn, or yearly contract value and churn.
  const arpu = pick.one('arpu_monthly');
  const churn = pick.one('churn_monthly', 'ratio');
  const claimedLtvAt = pick.one('ltv');
  const ltvPage = claimedLtvAt ? [claimedLtvAt.claim.verification.page] : [];
  const monthly = isMoney(arpu) && churn !== undefined;
  const yearlyRevenue = monthly ? undefined : (pick.one('acv', undefined, ltvPage) ?? pick.one('arpu_annual', undefined, ltvPage));
  const yearlyChurn = monthly ? undefined : pick.one('churn_annual', 'ratio', ltvPage);
  const yearly = isMoney(yearlyRevenue) && yearlyChurn !== undefined;
  if (monthly || yearly) {
    const revenue = (monthly ? arpu : yearlyRevenue)!;
    const lost = (monthly ? churn : yearlyChurn)!;
    const near = [revenue.claim.verification.page, lost.claim.verification.page];
    const gm = pick.one('gross_margin', 'ratio', near);
    const cac = pick.one('cac', undefined, near);
    const ltv = pick.one('ltv', undefined, near);
    const ltvCac = pick.one('ltv_cac', 'multiple', near);
    const payback = pick.one('payback_months', undefined, near);
    if (sameCurrency(revenue, cac, ltv)) {
      const r = unitEconomics({
        ...(monthly ? { arpuMonthly: revenue.t.value, churnMonthly: lost.t.value } : { revenueAnnual: revenue.t.value, churnAnnual: lost.t.value }),
        grossMargin: gm?.t.value ?? null,
        cac: isMoney(cac) ? cac!.t.value : null,
        claimedLtv: isMoney(ltv) ? ltv!.t.value : null,
        claimedLtvCac: ltvCac?.t.value ?? null,
        claimedPaybackMonths: payback?.t.value ?? null,
      });
      runs.push(run(r, [revenue, gm, lost, cac, ltv, ltvCac, payback], 'unit_economics'));
    }
  }
  // With no churn to rebuild LTV from, the ratio still has to be LTV ÷ CAC.
  if (!runs.some((r) => r.result.tool === 'unit_economics') && isMoney(claimedLtvAt)) {
    const cac = pick.one('cac', undefined, ltvPage);
    const ltvCac = pick.one('ltv_cac', 'multiple', ltvPage);
    if (isMoney(cac) && ltvCac && sameCurrency(claimedLtvAt, cac)) {
      runs.push(run(ltvCacRatio({ ltv: claimedLtvAt!.t.value, cac: cac!.t.value, claimed: ltvCac.t.value }), [claimedLtvAt, cac, ltvCac], 'unit_economics'));
    }
  }

  // Runway.
  const cash = pick.one('cash');
  const burn = pick.one('burn_monthly');
  const runwayMonths = pick.one('runway_months');
  if (isMoney(cash) && isMoney(burn) && runwayMonths && sameCurrency(cash, burn)) {
    runs.push(run(runway({ cash: cash!.t.value, monthlyNetBurn: burn!.t.value, claimedMonths: runwayMonths.t.value }), [cash, burn, runwayMonths], 'runway'));
  }

  // TAM ≥ SAM ≥ SOM.
  const tam = pick.one('tam');
  const sam = pick.one('sam');
  const som = pick.one('som');
  if ([tam, sam, som].filter(isMoney).length >= 2 && sameCurrency(tam, sam, som)) {
    const years = som?.t.period?.year && som.t.period.year > 2000 ? som.t.period.year - asOfYear : null;
    const r = marketFunnel({
      tam: isMoney(tam) ? tam!.t.value : null,
      sam: isMoney(sam) ? sam!.t.value : null,
      som: isMoney(som) ? som!.t.value : null,
      years: years !== null && years > 0 ? years : null,
    });
    runs.push(run(r, [tam, sam, som], 'market_funnel'));
  }

  // A market size the slide multiplies out itself ("214,000 × $2,220 = $575M").
  const written = new Set<string>();
  for (const tc of ['tam', 'sam', 'som'].flatMap((m) => pick.all(m))) {
    if (!isMoney(tc)) continue;
    const onSlide = opts.pages?.find((p) => p.page === tc.claim.verification.page)?.text;
    for (const text of [tc.claim.quote, ...(onSlide ? writtenEquationsOnPage(onSlide) : [])]) {
      const eq = parseWrittenProduct(text);
      // The equation must end in this claim's own figure.
      if (!eq || Math.abs(eq.claimed - tc.t.value) > 0.005 * tc.t.value) continue;
      const key = `${tc.claim.verification.page}|${eq.price}|${eq.claimed}`;
      if (written.has(key)) continue;
      written.add(key);
      const tries = eq.counts.flatMap((customers) =>
        (eq.monthly ? [1, 12] : [1]).map((perYear) => bottomUpMarket({ customers, price: eq.price, perYear, claimedMarket: eq.claimed, explicitProduct: true })),
      );
      // Any reading of the sentence that multiplies out clears it; otherwise report the largest count, once.
      // The count and price in the sum are marked on the slide too, when the Reader listed them.
      const factors = tcs.filter((o) => o !== tc && o.claim.verification.page === tc.claim.verification.page && [eq.price, ...eq.counts].some((x) => valuesClose(o.t.value, x)));
      const result = tries.find((r) => r.verdict === 'consistent') ?? tries[0]!;
      // Say which market it is, so nobody downstream has to guess (the Skeptic once called a SAM a TAM).
      const named = /^(?:tam|sam|som)$/.test(tc.metric) ? { ...result, explanation: `${tc.metric.toUpperCase()} on this slide: ${result.explanation.replace(/^The/, 'the')}` } : result;
      runs.push(run(named, [tc, ...factors], 'bottom_up_market'));
    }
  }

  // Longer sums a slide writes out ("3,200 farms × 18% × $4,900 = $4.1M"), read from its text alone.
  for (const slide of opts.pages ?? []) {
    for (const chain of writtenChainsOnPage(slide.text)) {
      const figures = [chain.claimed, ...chain.factors.map((f) => (f.kind === 'percent' ? f.value / 100 : f.value))];
      const used = tcs.filter((tc) => tc.claim.verification.page === slide.page && figures.some((x) => valuesClose(tc.t.value, x)));
      const r = run(writtenProduct(chain), used, 'arithmetic');
      runs.push({ ...r, pages: [slide.page] });
    }
  }

  // Use of funds: shares sum to 100%; amounts sum to the raise.
  // A "Total" row is the sum of the others, not one more use of the money.
  const isTotalRow = (tc: TypedClaim) => /^\W*total\b/i.test(tc.claim.quote);
  const allShares = pick.all('use_of_funds_share').filter((tc) => tc.t.unit === 'ratio');
  const shares = allShares.filter((tc) => !isTotalRow(tc) && !(allShares.length > 2 && Math.abs(tc.t.value - 1) < 0.001));
  let sharesSum: number | undefined;
  if (shares.length >= 2) {
    const r = shareSum({ label: 'Use of funds', parts: shares.map((s) => s.t.value) });
    sharesSum = r.verdict === 'inconsistent' ? (r.result as { sum?: number }).sum : undefined;
    runs.push(run(r, shares, 'share_sum'));
  }
  const raise = pick.one('raise_amount');
  const allAmounts = pick.all('use_of_funds_amount').filter(isMoney);
  const amounts = allAmounts.filter((tc) => !isTotalRow(tc) && !(allAmounts.length > 2 && isMoney(raise) && Math.abs(tc.t.value - raise!.t.value) <= 0.005 * raise!.t.value));
  if (amounts.length >= 2 && isMoney(raise) && sameCurrency(raise, ...amounts) && !raise!.t.range) {
    const r = shareSum({ label: `Use-of-funds amounts against the ${fmtUsd(raise!.t.value)} raise`, parts: amounts.map((a) => a.t.value / raise!.t.value) });
    const amountsSum = (r.result as { sum?: number }).sum;
    // The same slide error seen twice (shares add to 105%, amounts add to 105% of the raise) is one finding.
    const sameAsShares = r.verdict === 'inconsistent' && sharesSum !== undefined && amountsSum !== undefined && Math.abs(amountsSum - sharesSum) < 0.01;
    if (!sameAsShares) runs.push(run(r, [raise, ...amounts], 'share_sum'));
  }

  // Forecast shape: one value per year, at least three years.
  const forecast = [...pick.all('forecast_revenue'), ...pick.all('revenue')].filter((tc) => isMoney(tc) && tc.t.period?.year);
  const byYear = new Map<number, TypedClaim>();
  for (const tc of forecast) if (!byYear.has(tc.t.period!.year!)) byYear.set(tc.t.period!.year!, tc);
  if (byYear.size >= 3) {
    const years = [...byYear.keys()].sort((a, b) => a - b);
    const used = years.map((y) => byYear.get(y)!);
    runs.push(run(projectionShape({ values: used.map((u) => u.t.value), labels: years.map(String) }), used, 'projection_aggressive'));
  }

  const findings: Finding[] = [];
  const passed: ToolRun[] = [];
  for (const r of runs) {
    const v = r.result.verdict;
    if (v === 'inconsistent' || v === 'aggressive') {
      findings.push({
        id: '',
        category: r.category,
        severity: assignSeverity({ origin: 'rules', category: r.category, verdict: v, grounded: true }),
        origin: 'rules',
        verdict: v,
        title: titleFor(r),
        explanation: r.result.explanation,
        claimIds: r.claimIds,
        pages: r.pages,
        tool: r.result.tool,
        working: r.result.working,
        implied: r.result.implied,
        grounded: true,
      });
    } else if (v === 'consistent') {
      passed.push(r);
    }
  }

  // Cross-slide conflicts.
  const byId = new Map(claims.map((c) => [c.id, c]));
  for (const c of findConflicts(claims)) {
    findings.push({
      id: '',
      category: 'cross_slide_conflict',
      severity: 'high',
      origin: 'consistency',
      verdict: 'inconsistent',
      title: `Slides disagree on ${metricName(c.metric)}`,
      explanation: c.explanation,
      claimIds: c.claimIds,
      pages: c.pages,
      working: c.claimIds.map((id) => `p.${byId.get(id)?.verification.page}: "${byId.get(id)?.quote}"`),
      implied: [],
      grounded: true,
    });
  }

  // Unsourced market sizes. The model often leaves "source" empty although the slide prints one under the
  // figure, so code looks for a citation on the slide itself before it says there is none.
  const cited = new Set((opts.pages ?? []).filter((p) => hasAttribution(p.text)).map((p) => p.page));
  const unsourced = tcs.filter((tc) => ['tam', 'sam', 'som'].includes(tc.metric) && !tc.claim.source && !cited.has(tc.claim.verification.page));
  if (unsourced.length) {
    findings.push({
      id: '',
      category: 'unsourced',
      severity: 'low',
      origin: 'rules',
      verdict: 'flag',
      title: 'Market size cites no source',
      explanation: `${unsourced.map((u) => `"${u.claim.quote}" (p.${u.claim.verification.page})`).join(', ')} ${unsourced.length > 1 ? 'have' : 'has'} no source on the slide.`,
      claimIds: unsourced.map((u) => u.claim.id),
      pages: [...new Set(unsourced.map((u) => u.claim.verification.page))],
      working: [],
      implied: [],
      grounded: true,
    });
  }

  return { findings, passed, ambiguous: [...pick.ambiguous], runs };
}

/**
 * True when the slide text carries a citation: "Source: …", or a publisher-like word followed by a year
 * ("Plainsview Land Survey 2024", "county business-license data, 2026"). Errs towards "cited".
 */
export function hasAttribution(text: string): boolean {
  return /\b(?:sources?|according to)\s*:?\s/i.test(text) || /\b(?:survey|report|research|census|study|data|statistics|bureau|association|institute|database|index)\b[^\n]{0,40}\b(?:19|20)\d{2}\b(?=\s*[.)\];]?\s*$)/im.test(text);
}

function titleFor(r: ToolRun): string {
  switch (r.result.tool) {
    case 'revenue_math':
      return 'ARR does not match MRR × 12';
    case 'unit_economics':
      return 'Unit economics do not follow from their inputs';
    case 'runway':
      return 'Runway does not match cash ÷ burn';
    case 'market_funnel':
      return r.result.verdict === 'aggressive' ? 'SOM is a large share of SAM' : 'Market funnel is inverted';
    case 'share_sum':
      return 'Use of funds does not add up';
    case 'growth_rate':
      return 'Growth claim does not match the deck\'s own series';
    case 'projection_shape':
      return 'Forecast is a hockey stick';
    case 'bottom_up_market':
      return 'Market size does not multiply out';
    case 'written_product':
      return 'A sum written on the slide does not multiply out';
    default:
      return r.result.explanation.slice(0, 80);
  }
}
