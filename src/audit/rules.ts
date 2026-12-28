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
  RUNWAY_TOLERANCE_MONTHS,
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
import { DIFFERENT_THINGS, isPastRaise, NOT_A_POINT, rateSubject, seriesKey, yearSpan } from '../verify/same-thing';
import { spotNumbers } from '../verify/spotter';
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
  /** Tells apart two problems with the same title (see Finding.subject). */
  subject?: string;
  /** Overrides the standard title. */
  title?: string;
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

/** ARR that is signed or promised but not yet running is not MRR × 12. */
export const NOT_RUNNING = /\b(?:contracted|committed|booked|signed|carr|letters? of intent|lois?|pipeline|not yet live)\b/i;
/** An LTV cut off at some horizon. */
const CAPPED_LTV = /\bcapp?ed\b|\bcap (?:of|at)\b|\b\d+[\s-]?(?:year|yr|month|mo)s?\b[^\n]{0,20}\bltv\b|\bltv\b[^\n]{0,30}\b(?:over|within|for) \d+ (?:years?|months?)\b|\bdiscounted\b/i;
const SPELLED = '(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty)';
/** "a three-year life", "5-year lifetime value", "a life of 4 years": the slide says where its LTV stops. */
const STATED_LIFE = new RegExp(`\\b${SPELLED}[\\s-](?:year|yr|month)s?[\\s-](?:customer\\s+)?(?:life(?:time)?|horizon|window)\\b|\\blife(?:time)? of ${SPELLED} (?:years?|months?)\\b`, 'i');
/** A life as one factor of a written sum: "× 36 months". */
const TIMES_A_PERIOD = /(?:[×*]|\s[xX]\s)\s*\d+(?:\.\d+)?[\s-]?(?:years?|yrs?|months?|mos?)\b/i;
/** A bare factor ("× 6 =") is a life when the words around it speak of one. */
const TIMES_A_NUMBER = /(?:[×*]|\s[xX]\s)\s*\d+(?:\.\d+)?\s*(?==|[×*]|\s[xX]\s)/;

/** The slide writes its LTV out as its own multiplication with a life in it, so it is not the churn formula. */
function multipliedOutWithALife(ltv: number, quote: string, slide: string, words: string): boolean {
  return [quote, ...writtenEquationsOnPage(slide)].some((text) => {
    const equals = text.lastIndexOf('=');
    const result = equals < 0 ? undefined : spotNumbers(0, text.slice(equals + 1)).find((s) => s.kind === 'currency');
    if (!result || !valuesClose(result.value, ltv)) return false;
    return TIMES_A_PERIOD.test(text) || (TIMES_A_NUMBER.test(text) && /\b(?:life|lifetime)\b/i.test(words));
  });
}

/** Runway words that count money still to be raised. */
export const COUNTS_THE_RAISE = /\b(?:raise|raises|raised|raising|(?:this|the) (?:\S+ )?(?:seed )?round|seed round|pre-seed|series [a-d]|post[\s-](?:raise|round|money|funding)|after (?:the |this )?funding|with (?:this|the) (?:funding|investment))\b/i;
/** A line that breaks down part of another one. */
const SUB_LINE = /\bof which\b|\bincl(?:uding\b|\.)/i;
const SUB_LINE_BEFORE = /(?:of which|including|incl\.)[^0-9)]{0,25}$/i;

/** True when both figures are dated and the dates differ. A year alone matches any month of that year. */
export function differentDates(a: TypedClaim, b: TypedClaim): boolean {
  const [x, y] = [a.t.period, b.t.period];
  if (!x?.year || !y?.year) return false;
  const month = (p: NonNullable<typeof x>) => p.month ?? (p.quarter ? p.quarter * 3 : p.half ? p.half * 6 : undefined);
  const [m, n] = [month(x), month(y)];
  return x.year !== y.year || (m !== undefined && n !== undefined && m !== n);
}

/**
 * Use-of-funds lines grouped into the breakdowns to add up. A summary slide repeats the ask slide, so each slide
 * with two or more lines is its own breakdown (the same one twice counts once); lines spread one per slide are
 * added together, each distinct line once.
 */
function breakdowns(lines: TypedClaim[]): TypedClaim[][] {
  const bySlide = new Map<number, TypedClaim[]>();
  for (const tc of lines) bySlide.set(tc.claim.verification.page, [...(bySlide.get(tc.claim.verification.page) ?? []), tc]);
  const whole = [...bySlide.values()].filter((g) => g.length >= 2);
  const seen = new Set<string>();
  if (whole.length) return whole.filter((g) => !seen.has(String(g.map((t) => t.t.value).sort())) && seen.add(String(g.map((t) => t.t.value).sort())));
  const once = lines.filter((tc) => {
    const key = `${(tc.claim.quote.toLowerCase().match(/[a-z]{2,}/g) ?? []).join(' ')}|${tc.t.value}`;
    return !seen.has(key) && seen.add(key);
  });
  return once.length >= 2 ? [once] : [];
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
  // Money raised before is not the raise a use of funds or a runway speaks of.
  const pick = new Picker(tcs.filter((tc) => tc.metric !== 'raise_amount' || !isPastRaise(tc.claim)));
  const runs: ToolRun[] = [];
  const slideText = (page: number) => opts.pages?.find((p) => p.page === page)?.text ?? '';
  /** The one slide line a claim was found on: its row label. */
  const ownLine = (tc: TypedClaim) => {
    const { page, start } = tc.claim.verification;
    const text = slideText(page);
    return start === undefined ? '' : text.slice(text.lastIndexOf('\n', start) + 1).split('\n')[0]!;
  };
  /** The claim's own words and the slide line that holds them with the line above (its label, often). */
  const around = (tc: TypedClaim) => {
    const lines = slideText(tc.claim.verification.page).split('\n');
    const quote = tc.claim.quote.toLowerCase().trim();
    const at = lines.findIndex((l) => l.toLowerCase().includes(quote));
    return [tc.claim.quote, tc.claim.statement, ...(at >= 0 ? lines.slice(Math.max(0, at - 1), at + 1) : [])].join(' \n ');
  };

  // ARR vs MRR × 12. Only for the same date, and not for revenue that is signed but not yet running.
  const arr = pick.one('arr');
  const mrr = pick.one('mrr');
  const sameSize = isMoney(arr) && isMoney(mrr) && Math.max(arr!.t.value, mrr!.t.value * 12) <= DIFFERENT_THINGS * Math.min(arr!.t.value, mrr!.t.value * 12);
  if (sameSize && sameCurrency(arr, mrr) && !differentDates(arr!, mrr!) && !NOT_RUNNING.test(around(arr!))) {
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
      // The rate must be of this series: "user growth" is not revenue's, and a stated span must be covered.
      const subject = rateSubject(mom.claim);
      const span = yearSpan(mom.claim);
      if (subject === null || (subject && subject !== seriesKey(metric))) continue;
      if (span && (first.t.period!.year! > span[0] || last.t.period!.year! < span[1])) continue;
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
      // A capped or N-year LTV is below the lifetime formula on purpose: then only its ratio to CAC is checked.
      const uncapped = (revenue.t.value * (gm?.t.value ?? 1)) / lost.t.value;
      const limited = (tc: TypedClaim) => {
        const words = around(tc);
        return CAPPED_LTV.test(words) || STATED_LIFE.test(words) || multipliedOutWithALife(tc.t.value, tc.claim.quote, slideText(tc.claim.verification.page), words);
      };
      const capped = isMoney(ltv) && ltv!.t.value < uncapped && limited(ltv!);
      const r = unitEconomics({
        ...(monthly ? { arpuMonthly: revenue.t.value, churnMonthly: lost.t.value } : { revenueAnnual: revenue.t.value, churnAnnual: lost.t.value }),
        grossMargin: gm?.t.value ?? null,
        cac: isMoney(cac) ? cac!.t.value : null,
        claimedLtv: isMoney(ltv) && !capped ? ltv!.t.value : null,
        claimedLtvCac: capped ? null : (ltvCac?.t.value ?? null),
        claimedPaybackMonths: payback?.t.value ?? null,
      });
      runs.push(run(r, [revenue, gm, lost, cac, ...(capped ? [] : [ltv, ltvCac]), payback], 'unit_economics'));
      if (capped && isMoney(cac) && ltvCac) runs.push(run(ltvCacRatio({ ltv: ltv!.t.value, cac: cac!.t.value, claimed: ltvCac.t.value }), [ltv, cac, ltvCac], 'unit_economics'));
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
    const r = runway({ cash: cash!.t.value, monthlyNetBurn: burn!.t.value, claimedMonths: runwayMonths.t.value });
    const withRaise = r.verdict === 'inconsistent' && runwayMonths.t.value > cash!.t.value / Math.abs(burn!.t.value) && COUNTS_THE_RAISE.test(around(runwayMonths));
    if (!withRaise) runs.push(run(r, [cash, burn, runwayMonths], 'runway'));
    else {
      // "This round gives us 18 months" counts money that is not in the bank yet. Never serious.
      const raised = pick.one('raise_amount');
      const total = isMoney(raised) && sameCurrency(cash, raised) ? (cash!.t.value + raised!.t.value) / Math.abs(burn!.t.value) : null;
      if (total === null || total < runwayMonths.t.value - RUNWAY_TOLERANCE_MONTHS) {
        const explanation =
          total === null
            ? `${r.explanation} The slide ties these months to a raise whose amount code could not read: check that the raise covers the difference.`
            : `${r.explanation} With the ${fmtUsd(raised!.t.value)} raise added it is ${total.toFixed(1)} months, still short of ${runwayMonths.t.value}.`;
        runs.push({ ...run({ ...r, verdict: 'aggressive', explanation }, [cash, burn, raised, runwayMonths], 'runway'), title: 'Check the runway that counts the raise' });
      }
    }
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
      // A second count of like size ("12 metros" is not one), or a monthly price under an undated total:
      // which input is which is not certain, so nothing is solved for.
      const unsolved = { ...result };
      delete unsolved.needed;
      const certain = eq.counts.slice(1).every((c) => c * 100 < eq.counts[0]!) && !eq.monthly ? result : unsolved;
      // Say which market it is, so nobody downstream has to guess (the Skeptic once called a SAM a TAM).
      const named = /^(?:tam|sam|som)$/.test(tc.metric) ? { ...certain, explanation: `${tc.metric.toUpperCase()} on this slide: ${result.explanation.replace(/^The/, 'the')}` } : certain;
      runs.push({ ...run(named, [tc, ...factors], 'bottom_up_market'), subject: tc.metric });
    }
  }

  // Longer sums a slide writes out ("3,200 farms × 18% × $4,900 = $4.1M"), read from its text alone.
  for (const slide of opts.pages ?? []) {
    for (const chain of writtenChainsOnPage(slide.text)) {
      const figures = [chain.claimed, ...chain.factors.map((f) => (f.kind === 'percent' ? f.value / 100 : f.value))];
      const used = tcs.filter((tc) => tc.claim.verification.page === slide.page && figures.some((x) => valuesClose(tc.t.value, x)));
      const r = run(writtenProduct(chain), used, 'arithmetic');
      runs.push({ ...r, pages: [slide.page], ...(chain.words ? { subject: chain.words } : {}) });
    }
  }

  // Use of funds: shares sum to 100%; amounts sum to the raise.
  // A "Total" row is the sum of the others, not one more use of the money, and "of which" lines are inside one.
  const isTotalRow = (tc: TypedClaim) => /^\W*total\b/i.test(tc.claim.quote);
  const isPartOfLine = (tc: TypedClaim) => {
    if (SUB_LINE.test(tc.claim.quote)) return true;
    const text = slideText(tc.claim.verification.page).replace(/\s+/g, ' ').toLowerCase();
    const at = text.indexOf(tc.claim.quote.replace(/\s+/g, ' ').toLowerCase());
    return at > 0 && SUB_LINE_BEFORE.test(text.slice(Math.max(0, at - 40), at));
  };
  const allShares = pick.all('use_of_funds_share').filter((tc) => tc.t.unit === 'ratio');
  const shares = allShares.filter((tc) => !isTotalRow(tc) && !isPartOfLine(tc) && !(allShares.length > 2 && Math.abs(tc.t.value - 1) < 0.001));
  const shareSums: number[] = [];
  for (const group of breakdowns(shares)) {
    const r = shareSum({ label: 'Use of funds', parts: group.map((s) => s.t.value) });
    if (r.verdict === 'inconsistent') shareSums.push((r.result as { sum: number }).sum);
    runs.push({ ...run(r, group, 'share_sum'), subject: 'shares' });
  }
  const raise = pick.one('raise_amount');
  const allAmounts = pick.all('use_of_funds_amount').filter(isMoney);
  const amounts = allAmounts.filter((tc) => !isTotalRow(tc) && !isPartOfLine(tc) && !(allAmounts.length > 2 && isMoney(raise) && Math.abs(tc.t.value - raise!.t.value) <= 0.005 * raise!.t.value));
  if (isMoney(raise) && !raise!.t.range) {
    for (const group of breakdowns(amounts)) {
      if (!sameCurrency(raise, ...group)) continue;
      const r = shareSum({ label: `Use-of-funds amounts against the ${fmtUsd(raise!.t.value)} raise`, parts: group.map((a) => a.t.value / raise!.t.value) });
      const amountsSum = (r.result as { sum?: number }).sum;
      // The same slide error seen twice (shares add to 105%, amounts add to 105% of the raise) is one finding.
      const sameAsShares = r.verdict === 'inconsistent' && amountsSum !== undefined && shareSums.some((x) => Math.abs(amountsSum - x) < 0.01);
      if (!sameAsShares) runs.push({ ...run(r, [raise, ...group], 'share_sum'), subject: 'amounts' });
    }
  }

  // Forecast shape: one series, from one slide. One value per year, at least three years in a row.
  // Years only: a quarter's or a month's revenue beside annual forecasts would look like a leap that is not there.
  const forecast = [...pick.all('forecast_revenue'), ...pick.all('revenue')].filter(
    (tc) =>
      isMoney(tc) && tc.t.period?.year && !tc.t.period.quarter && !tc.t.period.half && !tc.t.period.month && tc.t.cadence !== 'monthly' && tc.t.cadence !== 'quarterly' &&
      !NOT_A_POINT.test(`${tc.claim.quote} ${tc.claim.statement} ${ownLine(tc)}`),
  );
  const slides = new Map<string, TypedClaim[]>();
  for (const tc of forecast) {
    const key = `${tc.claim.verification.page}|${tc.t.unit}`;
    slides.set(key, [...(slides.get(key) ?? []), tc]);
  }
  const shapes = new Set<string>();
  for (const points of slides.values()) {
    const byYear = new Map<number, TypedClaim>();
    let oneSeries = true;
    for (const tc of points) {
      const first = byYear.get(tc.t.period!.year!);
      if (!first) byYear.set(tc.t.period!.year!, tc);
      else if (!valuesClose(first.t.value, tc.t.value, CONSISTENCY_BAND)) oneSeries = false;
    }
    const years = [...byYear.keys()].sort((a, b) => a - b);
    if (!oneSeries || years.length < 3 || years.at(-1)! - years[0]! !== years.length - 1) continue;
    const used = years.map((y) => byYear.get(y)!);
    const values = used.map((u) => u.t.value);
    // A summary slide repeating the series is the same forecast.
    if (shapes.has(`${years}:${values}`)) continue;
    shapes.add(`${years}:${values}`);
    runs.push(run(projectionShape({ values, labels: years.map(String) }), used, 'projection_aggressive'));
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
        title: r.title ?? titleFor(r.result),
        ...(r.subject ? { subject: r.subject } : {}),
        explanation: r.result.explanation,
        claimIds: r.claimIds,
        pages: r.pages,
        tool: r.result.tool,
        working: r.result.working,
        implied: r.result.implied,
        ...(r.result.needed ? { needed: r.result.needed } : {}),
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
      severity: c.serious ? 'high' : 'medium',
      origin: 'consistency',
      verdict: 'inconsistent',
      title: `Slides disagree on ${metricName(c.metric)}`,
      subject: c.metric,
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
  return (
    // "Source: …", "(source Gartner)", "according to …". "Open source" names no publisher.
    /\baccording to\b|(?<!open[\s-])\bsources?\s*(?::|\s[—–-]\s)|\(\s*sources?\b/i.test(text) ||
    /^[^A-Za-z\n]*Sources?\s+(?!code\b)[A-Z]/m.test(text) ||
    /\b(?:survey|report|research|census|study|data|statistics|bureau|association|institute|database|index)\b[^\n]{0,40}\b(?:19|20)\d{2}\b(?=\s*[.)\];]?\s*$)/im.test(text)
  );
}

function titleFor(r: ToolResult): string {
  switch (r.tool) {
    case 'revenue_math':
      return 'ARR does not match MRR × 12';
    case 'unit_economics':
      return r.verdict === 'aggressive' ? 'A customer costs more than they return' : 'Unit economics do not follow from their inputs';
    case 'runway':
      return 'Runway does not match cash ÷ burn';
    case 'market_funnel':
      return r.verdict === 'aggressive' ? 'SOM is a large share of SAM' : 'Market funnel is inverted';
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
      return r.explanation.slice(0, 80);
  }
}
