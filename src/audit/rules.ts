import type { VerifiedClaim } from '../schema/claim';
import type { Finding, FindingCategory } from '../schema/finding';
import {
  bottomUpMarket,
  cacPayback,
  CONSISTENCY_BAND,
  fmtUsd,
  inCurrency,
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
import { intervalOf, isBounded, qualifier, type Bounds, type Interval } from '../verify/bounds';
import { claimMetric, findConflicts, metricName } from '../verify/consistency';
import { parseWrittenProduct, writtenChainsOnPage, writtenEquationsOnPage } from '../verify/equation';
import { normaliseClaim, type TypedValue } from '../verify/normalise';
import { valuesClose } from '../verify/quote';
import { DIFFERENT_THINGS, isGrowthRate, isPastRaise, NOT_A_POINT, placesOf, rateSubject, sameScope, seriesKey, yearSpan } from '../verify/same-thing';
import { spotNumbers, type NumberSpan } from '../verify/spotter';
import { burnMonths, moneySign, monthsPerUnit, saysYearlyOnly } from '../verify/units';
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
  /** Code restated the value per month; the figure as written is not this one. */
  converted?: boolean;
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
  /** A check the Auditor is not told about: it is not one the Auditor could repeat. */
  quiet?: boolean;
}

export interface RulesOutput {
  findings: Finding[];
  /** Checks that ran and passed (feed the clean-deck card and "what was checked"). */
  passed: ToolRun[];
  /** Metrics skipped because the deck gives more than one value. */
  ambiguous: string[];
  runs: ToolRun[];
  /** Comparisons left out because the two figures may not be of one thing. */
  notCompared?: string[];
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
/** Words that say the months are what the money in the bank gives, before any new round. */
const WITHOUT_RAISE = /\b(?:without|before|excluding|excl\.|prior to|not (?:counting|including))\s+(?:(?:the|this|that|any|a|an|our|new)\s+){0,2}(?:[\w$€£.,-]+\s+){0,2}?(?:raise|raising|round|funding|investment|financing)\b|\bpre-(?:raise|money|round|funding)\b|\bcurrent runway\b|\brunway (?:today|now|currently)\b/i;
/** A line above the runway counts for it only when it says the round buys the months. */
const RAISE_ABOVE = /\b(?:with (?:this|the|our) (?:\S+ )?(?:raise|round|funding|investment)|after (?:the |this )?(?:raise|round|funding)|post[\s-](?:raise|round|money|funding))\b|\b(?:raise|round|funding|investment)\b.{0,40}\b(?:gives?|extends?|funds?|buys?|provides?|delivers?)\b/i;
/** Whether a runway's own words (and the line over it) count money still to be raised. */
export const countsTheRaise = (own: string, above = ''): boolean => !WITHOUT_RAISE.test(own) && (COUNTS_THE_RAISE.test(own) || RAISE_ABOVE.test(above));

/** A line that breaks down part of another one: "of which", or "including" that leads its line or aside. */
const SUB_LINE = /\bof which\b|^\W*incl(?:uding\b|\.)|(?:[([,;:—–%]|\d\s?[KkMmBb]n?)[ \t]*incl(?:uding\b|\.)/i;
const SUB_LINE_BEFORE = /(?:\bof which\b|(?:^|[\n([,;:—–%])[ \t]*incl(?:uding\b|\.))[^0-9)]{0,25}$/i;

/** Burn stated against revenue, and a company that makes money, are not "cash ÷ net burn". */
export const GROSS_BURN = /\bgross\s+(?:monthly\s+|cash\s+)?burn\b|\bburn\b\s*\(gross\)|\bgross\s+monthly\s+(?:spend|expenses)\b/i;
export const NET_OF_REVENUE = /\bnet of (?:revenue|sales|income|collections)\b|\b(?:with|including|after) (?:projected |expected |current )?revenue\b/i;
export const MAKES_MONEY = /(?<!\b(?:to|until|till|by|before|toward|towards|reach|reaching|reaches|be|become|becoming|yet|not)\s+(?:being\s+|a\s+)?)\b(?:(?:cash[\s-]?flow|ebitda)[\s-]+(?:positive|profitable)|positive\s+(?:operating\s+)?cash[\s-]?flow|(?:we are|we're|already|currently) profitable)\b/i;
export const REVENUE_METRIC = /^(?:arr|mrr|revenue(?:_monthly|_quarterly|_annual)?)$/;

/** A yearly growth claim about the company's own figures, not about its market or its plans. */
const YEARLY_GROWTH = /\byoy\b|\by\/y\b|year[\s-](?:over|on)[\s-]year|\bannual(?:ly)?\b|\byearly\b|(?:^|_)yoy(?:_|$)/i;
const NOT_OWN = /\b(?:market|industry|sector|category|tam|sam|som|competitors?|peers?)\b/i;
const AHEAD = /\b(?:target(?:s|ed|ing)?|goals?|forecast(?:s|ed)?|projected|projections?|expect(?:s|ed)?|plan(?:s|ned)?|will|aim(?:s|ing)?)\b/i;
const YEARLY_SERIES = /^(?:arr|mrr|revenue|revenue_annual|gmv|customer_count|paying_customers|users|active_users|paying_users)$/;
/** The words a rate may use and still name nothing else: "Engagement up 200% YoY" is not the revenue's rate. */
const RATE_WORDS = new Set('growth grow grows grew growing yoy y year years over on annual annually yearly up by of we our the a is are was x times increase increased rate and in to from'.split(' '));
const namesNothing = (quote: string) => (quote.toLowerCase().replace(/\d[\d.,]*\s?(?:[kmb]\b|[%×x])?/g, ' ').match(/[a-z]+/g) ?? []).every((w) => RATE_WORDS.has(w));

/** The usual floor and ceiling; under them the deck gets a note, not a finding against its arithmetic. */
const LTV_CAC_FLOOR = 3;
const PAYBACK_CEILING = 24;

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
  pages?: ReadonlyArray<{ page: number; text: string; runs?: ReadonlyArray<{ x: number; fontSize: number }>; runStarts?: readonly number[] }>;
}

/** Intervals for the calculator inputs whose words bound them; `divide` restates yearly figures per month. */
function boundsOf(inputs: Record<string, TypedClaim | undefined>, divide: Record<string, number> = {}): { bounds?: Bounds } {
  const entries = Object.entries(inputs).flatMap(([key, tc]): Array<[string, Interval]> => {
    if (!tc || !isBounded(tc.t)) return [];
    const [low, high] = intervalOf(tc.t);
    return [[key, [low / (divide[key] ?? 1), high / (divide[key] ?? 1)]]];
  });
  return entries.length ? { bounds: Object.fromEntries(entries) } : {};
}

/** The bound a span's own words put on a number written in a sum. */
function spanBound(text: string, value: number): Interval | undefined {
  const span: NumberSpan | undefined = spotNumbers(0, text).find((s) => valuesClose(s.value, value));
  if (!span) return undefined;
  const words = qualifier(text.slice(0, span.start), text.slice(span.end));
  const t = { value, approx: span.approx || words.approx, atLeast: !words.atMost && (span.plus || words.atLeast), atMost: words.atMost };
  return isBounded(t) ? intervalOf(t) : undefined;
}

export function runRules(claims: VerifiedClaim[], opts: RulesOptions = {}): RulesOutput {
  const asOfYear = opts.asOfYear ?? new Date().getFullYear();
  const runs: ToolRun[] = [];
  const notCompared: string[] = [];
  const slideText = (page: number) => opts.pages?.find((p) => p.page === page)?.text ?? '';
  /** The one slide line a claim was found on: its row label. */
  const ownLine = (tc: TypedClaim) => {
    const { page, start } = tc.claim.verification;
    const text = slideText(page);
    return start === undefined ? '' : text.slice(text.lastIndexOf('\n', start) + 1).split('\n')[0]!;
  };
  /** The slide line that holds the whole quote, and the line over it. */
  const linesAt = (tc: TypedClaim): [line: string, above: string] => {
    const lines = slideText(tc.claim.verification.page).split('\n');
    const quote = tc.claim.quote.toLowerCase().trim();
    const at = lines.findIndex((l) => l.toLowerCase().includes(quote));
    return at < 0 ? [ownLine(tc), ''] : [lines[at]!, lines[at - 1] ?? ''];
  };
  /** The claim's own words and the slide line that holds them with the line above (its label, often). */
  const around = (tc: TypedClaim) => [tc.claim.quote, tc.claim.statement, ...linesAt(tc).reverse()].join(' \n ');
  /** A quote cut short of "at least", "under" or "+": the slide line still says it. */
  const withSlideWords = (tc: TypedClaim): TypedClaim => {
    if (isBounded(tc.t) || tc.claim.value === null) return tc;
    const [line] = linesAt(tc);
    const from = line.toLowerCase().indexOf(tc.claim.quote.toLowerCase().trim());
    if (from < 0) return tc;
    const raw = tc.claim.value;
    const span = spotNumbers(0, line).find((s) => s.start >= from && s.end <= from + tc.claim.quote.length && (valuesClose(s.value, raw) || valuesClose(s.value, raw * 100)));
    if (!span) return tc;
    const words = qualifier(line.slice(0, span.start), line.slice(span.end));
    const atLeast = !words.atMost && Boolean(span.plus || words.atLeast);
    if (!atLeast && !words.atMost && !words.approx) return tc;
    return { ...tc, t: { ...tc.t, atLeast, atMost: Boolean(words.atMost), approx: Boolean(words.approx) } };
  };
  /** Restates a figure in months (or per month); null when its period cannot be told. */
  const perMonth = (tc: TypedClaim): TypedClaim | null => {
    let factor = 1;
    if (tc.metric === 'runway_months' || tc.metric === 'payback_months') {
      const months = monthsPerUnit(tc.claim, tc.t.unit);
      if (months === null) return null;
      factor = months;
    } else if (tc.metric === 'burn_monthly') {
      const months = burnMonths(tc.claim, tc.t, linesAt(tc)[0]);
      if (months === null) return null;
      factor = 1 / months;
    } else if ((tc.metric === 'arpu_monthly' || tc.metric === 'churn_monthly') && saysYearlyOnly(tc.claim)) return null;
    if (factor === 1) return tc;
    const range = tc.t.range ? { low: tc.t.range.low * factor, high: tc.t.range.high * factor } : undefined;
    return { ...tc, converted: true, t: { ...tc.t, value: tc.t.value * factor, ...(range ? { range } : {}) } };
  };

  const tcs = typedClaims(claims).map(withSlideWords);
  const usable = tcs.flatMap((tc): TypedClaim[] => {
    const restated = perMonth(tc);
    if (restated) return [restated];
    notCompared.push(`${metricName(tc.metric)} (slide ${tc.claim.verification.page}: its period is not clear)`);
    return [];
  });
  // Money raised before is not the raise a use of funds or a runway speaks of.
  const pick = new Picker(usable.filter((tc) => tc.metric !== 'raise_amount' || !isPastRaise(tc.claim)));
  /** Ratios from the slide's own figures that are sound arithmetic and weak business. */
  const weak: ToolRun[] = [];

  // ARR vs MRR × 12. Only for the same date, and not for revenue that is signed but not yet running.
  const arr = pick.one('arr');
  const mrr = pick.one('mrr');
  const sameSize = isMoney(arr) && isMoney(mrr) && Math.max(arr!.t.value, mrr!.t.value * 12) <= DIFFERENT_THINGS * Math.min(arr!.t.value, mrr!.t.value * 12);
  if (sameSize && sameCurrency(arr, mrr) && !differentDates(arr!, mrr!) && !NOT_RUNNING.test(around(arr!))) {
    const r = revenueMath({ mrr: mrr!.t.value, arr: arr!.t.value, ...boundsOf({ mrr, arr }) });
    const pages = new Set([arr!.claim.verification.page, mrr!.claim.verification.page]);
    if (r.verdict === 'consistent' || sameScope(arr!.claim, mrr!.claim)) runs.push(run(r, [arr, mrr], pages.size > 1 ? 'cross_slide_conflict' : 'arithmetic'));
    else notCompared.push(`ARR and MRR (slides ${[...pages].join(' and ')}: their words may mean different things)`);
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
      const rate = growthRate({ start: first.t.value, end: last.t.value, periods: months, periodUnit: 'month', claimedRate: mom.t.value, ...boundsOf({ start: first, end: last, claimedRate: mom }) });
      runs.push(run(rate, [first, last, mom], 'growth'));
      break;
    }
  }

  // "3x year over year" against the same measure a year apart. Only an overstated rate is a finding.
  const stated = new Set<string>();
  for (const claim of tcs) {
    const words = `${claim.claim.quote} ${claim.claim.statement} ${linesAt(claim)[0]}`;
    if ((claim.t.unit !== 'ratio' && claim.t.unit !== 'multiple') || !isGrowthRate(claim.claim)) continue;
    if (!YEARLY_GROWTH.test(`${claim.metric} ${claim.claim.quote} ${claim.claim.period ?? ''}`) || /(?:^|_)(?:mom|qoq)(?:_|$)/.test(claim.metric) || NOT_OWN.test(claim.claim.quote) || AHEAD.test(words)) continue;
    const subject = rateSubject(claim.claim);
    if (subject === null || (!subject && !namesNothing(claim.claim.quote)) || stated.has(`${subject}|${claim.t.value}`)) continue;
    // One series per measure and time of year; a year with two different values is no series.
    const groups = new Map<string, Map<number, TypedClaim | null>>();
    for (const tc of tcs) {
      const p = tc.t.period;
      if (!YEARLY_SERIES.test(tc.metric) || !p?.year || p.year > asOfYear || !(tc.t.value > 0) || !(isMoney(tc) || tc.t.unit === 'count')) continue;
      // The running year with no month is a forecast or a part of a year.
      if (p.year === asOfYear && !p.month && !p.quarter) continue;
      const about = `${tc.claim.quote} ${tc.claim.statement} ${linesAt(tc)[0]}`;
      if (NOT_A_POINT.test(about) || AHEAD.test(about)) continue;
      const key = `${tc.metric}|${p.month ?? ''}|${p.quarter ?? ''}|${p.half ?? ''}|${tc.t.unit}`;
      const years = groups.get(key) ?? new Map<number, TypedClaim | null>();
      const seen = years.get(p.year);
      if (seen === undefined) years.set(p.year, tc);
      else if (seen && !valuesClose(seen.t.value, tc.t.value, CONSISTENCY_BAND)) years.set(p.year, null);
      groups.set(key, years);
    }
    const page = claim.claim.verification.page;
    let matching = [...groups].filter(([key, years]) =>
      subject ? seriesKey(key.split('|')[0]!) === subject : [...years.values()].some((tc) => tc?.claim.verification.page === page),
    );
    if (!subject && new Set(matching.map(([key]) => seriesKey(key.split('|')[0]!))).size > 1) matching = [];
    const span = yearSpan(claim.claim);
    const pairs = matching.flatMap(([, years]) =>
      [...years].flatMap(([year, from]) => {
        const next = span ? span[1] : year + 1;
        const to = years.get(next);
        // A segment's rate is not the whole company's.
        return from && to && (!span || year === span[0]) && sameScope(from.claim, claim.claim) && sameScope(to.claim, claim.claim) ? [{ from, to, periods: next - year }] : [];
      }),
    );
    // The fairest pair to the claim is the fastest one.
    const best = pairs.sort((a, b) => (b.to.t.value / b.from.t.value) ** (1 / b.periods) - (a.to.t.value / a.from.t.value) ** (1 / a.periods))[0];
    if (!best) continue;
    stated.add(`${subject}|${claim.t.value}`);
    const asRate = claim.t.unit === 'ratio';
    const rate = growthRate({
      start: best.from.t.value,
      end: best.to.t.value,
      periods: best.periods,
      periodUnit: 'year',
      ...(asRate ? { claimedRate: claim.t.value } : { claimedMultiple: claim.t.value }),
      ...boundsOf({ start: best.from, end: best.to, [asRate ? 'claimedRate' : 'claimedMultiple']: claim }),
    });
    const actual = best.to.t.value / best.from.t.value;
    const least = intervalOf(claim.t)[0];
    const overstated = asRate ? least > actual ** (1 / best.periods) - 1 : least > actual;
    const result: ToolResult = overstated ? rate : { ...rate, verdict: 'consistent', explanation: `${rate.explanation.split(' The deck says')[0]!} The claim does not overstate it.` };
    runs.push({ ...run(result, [best.from, best.to, claim], 'growth'), quiet: true });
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
        ...boundsOf({ revenue, grossMargin: gm, churn: lost, cac, claimedLtv: ltv, claimedLtvCac: ltvCac, claimedPaybackMonths: payback }),
      });
      const sums = run(r, [revenue, gm, lost, cac, ...(capped ? [] : [ltv, ltvCac]), payback], 'unit_economics');
      runs.push(sums);
      if (!capped) weak.push(sums);
      if (capped && isMoney(cac) && ltvCac) runs.push(run(ltvCacRatio({ ltv: ltv!.t.value, cac: cac!.t.value, claimed: ltvCac.t.value, ...boundsOf({ ltv, cac, claimed: ltvCac }) }), [ltv, cac, ltvCac], 'unit_economics'));
    }
  }
  // With no churn to rebuild LTV from, the ratio still has to be LTV ÷ CAC.
  if (!runs.some((r) => r.result.tool === 'unit_economics') && isMoney(claimedLtvAt)) {
    const cac = pick.one('cac', undefined, ltvPage);
    const ltvCac = pick.one('ltv_cac', 'multiple', ltvPage);
    if (isMoney(cac) && ltvCac && sameCurrency(claimedLtvAt, cac)) {
      const sums = run(ltvCacRatio({ ltv: claimedLtvAt!.t.value, cac: cac!.t.value, claimed: ltvCac.t.value, ...boundsOf({ ltv: claimedLtvAt, cac, claimed: ltvCac }) }), [claimedLtvAt, cac, ltvCac], 'unit_economics');
      runs.push(sums);
      weak.push(sums);
    }
  }
  // Payback needs no churn: CAC ÷ what a customer brings in a month.
  const statedPayback = pick.one('payback_months');
  if (statedPayback && !runs.some((r) => r.claimIds.includes(statedPayback.claim.id))) {
    const near = [statedPayback.claim.verification.page];
    const monthlyRevenue = pick.one('arpu_monthly', undefined, near);
    const revenue = monthlyRevenue ?? pick.one('acv', undefined, near) ?? pick.one('arpu_annual', undefined, near);
    const cac = pick.one('cac', undefined, near);
    if (isMoney(revenue) && isMoney(cac) && sameCurrency(revenue, cac)) {
      const gm = pick.one('gross_margin', 'ratio', near);
      const months = monthlyRevenue ? 1 : 12;
      const r = cacPayback({
        arpuMonthly: revenue!.t.value / months,
        grossMargin: gm?.t.value ?? null,
        cac: cac!.t.value,
        claimedMonths: statedPayback.t.value,
        ...boundsOf({ revenue, grossMargin: gm, cac, claimedPaybackMonths: statedPayback }, { revenue: months }),
      });
      const sums = run(r, [revenue, gm, cac, statedPayback], 'unit_economics');
      runs.push({ ...sums, quiet: true });
      weak.push(sums);
    }
  }

  // Runway.
  const cash = pick.one('cash');
  const burn = pick.one('burn_monthly');
  const runwayMonths = pick.one('runway_months');
  if (isMoney(cash) && isMoney(burn) && runwayMonths && sameCurrency(cash, burn)) {
    const burnWords = `${burn!.claim.quote} ${burn!.claim.statement} ${linesAt(burn!)[0]}`;
    const [line, above] = linesAt(runwayMonths);
    const runwayWords = `${runwayMonths.claim.quote} ${runwayMonths.claim.statement} ${line}`;
    const r = runway({ cash: cash!.t.value, monthlyNetBurn: burn!.t.value, claimedMonths: runwayMonths.t.value, ...boundsOf({ cash, monthlyNetBurn: burn, claimedMonths: runwayMonths }) });
    const gross = GROSS_BURN.test(burnWords);
    const hasRevenue = usable.some((tc) => REVENUE_METRIC.test(tc.metric) && isMoney(tc) && tc.t.value > 0);
    if (MAKES_MONEY.test(`${burnWords} ${runwayWords}`)) notCompared.push('Runway (the slides say the company is cash-flow positive, so cash ÷ burn does not apply)');
    else if (NET_OF_REVENUE.test(runwayWords) && !/\bnet\b/i.test(burnWords)) notCompared.push('Runway (it is stated net of revenue, and the burn is not said to be net)');
    else if (r.verdict !== 'inconsistent') runs.push(run(r, [cash, burn, runwayMonths], 'runway'));
    else if (gross && hasRevenue) notCompared.push('Runway against gross burn (the deck also has revenue, so net burn is lower)');
    else if (countsTheRaise(runwayWords, above)) {
      // "This round gives us 18 months" counts money that is not in the bank yet. Never serious.
      const raised = pick.one('raise_amount');
      const total = isMoney(raised) && sameCurrency(cash, raised) ? (cash!.t.value + raised!.t.value) / Math.abs(burn!.t.value) : null;
      if (total === null || total < runwayMonths.t.value - RUNWAY_TOLERANCE_MONTHS) {
        const explanation =
          total === null
            ? `${r.explanation} The slide ties these months to a raise whose amount code could not read: check that the raise covers the difference.`
            : `${r.explanation} With the ${fmtUsd(raised!.t.value)} raise added it is ${total.toFixed(1)} months, still short of ${runwayMonths.t.value}.`;
        runs.push({ ...run({ ...r, verdict: 'aggressive', explanation }, [cash, burn, raised, runwayMonths], 'runway'), title: 'Check the runway that counts the raise' });
      } else {
        const covered: ToolResult = { ...r, verdict: 'consistent', explanation: `With the ${fmtUsd(raised!.t.value)} raise added the runway is ${total.toFixed(1)} months, which covers the claim.` };
        delete covered.needed;
        runs.push({ ...run(covered, [cash, burn, raised, runwayMonths], 'runway'), quiet: true });
      }
    } else if (gross) {
      const explanation = `${r.explanation} The slide calls this gross burn: any revenue would stretch the runway.`;
      runs.push({ ...run({ ...r, verdict: 'aggressive', explanation }, [cash, burn, runwayMonths], 'runway'), title: 'Check the runway against gross burn' });
    } else runs.push(run(r, [cash, burn, runwayMonths], 'runway'));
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
      ...boundsOf({ tam, sam, som }),
    });
    // A market that should be the larger one but is narrowed to a place the smaller is not: no order to check.
    const narrower = (outer?: TypedClaim, inner?: TypedClaim) => isMoney(outer) && isMoney(inner) && inner!.t.value > outer!.t.value && placesOf(outer!.claim).some((p) => !placesOf(inner!.claim).includes(p));
    if (r.verdict === 'inconsistent' && (narrower(tam, sam) || narrower(sam, som) || narrower(tam, som))) notCompared.push('TAM, SAM and SOM (they are stated for different places)');
    else runs.push(run(r, [tam, sam, som], 'market_funnel'));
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
      const tries = eq.counts.flatMap((customers) => {
        const words = { customers: spanBound(text, customers), price: spanBound(text, eq.price), claimedMarket: isBounded(tc.t) ? intervalOf(tc.t) : spanBound(text.slice(text.lastIndexOf('=')), eq.claimed) };
        const bounds = Object.fromEntries(Object.entries(words).filter((w): w is [string, Interval] => w[1] !== undefined));
        return (eq.monthly ? [1, 12] : [1]).map((perYear) => bottomUpMarket({ customers, price: eq.price, perYear, claimedMarket: eq.claimed, explicitProduct: true, bounds }));
      });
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
      const equation = writtenEquationsOnPage(slide.text).find((e) => spotNumbers(0, e.slice(e.lastIndexOf('='))).some((x) => valuesClose(x.value, chain.claimed))) ?? '';
      const [left, right] = [equation.slice(0, equation.lastIndexOf('=')), equation.slice(equation.lastIndexOf('='))];
      const claimedBound = spanBound(right, chain.claimed);
      const factors = chain.factors.map((f) => {
        const bound = spanBound(left, f.value);
        return bound ? { ...f, bound } : f;
      });
      const r = run(writtenProduct({ ...chain, factors, ...(claimedBound ? { claimedBound } : {}) }), used, 'arithmetic');
      runs.push({ ...r, pages: [slide.page], ...(chain.words ? { subject: chain.words } : {}) });
    }
  }

  // Use of funds: shares sum to 100%; amounts sum to the raise.
  // A "Total" row is the sum of the others, not one more use of the money, and "of which" lines are inside one.
  const isTotalRow = (tc: TypedClaim) => /^\W*total\b/i.test(tc.claim.quote);
  const isPartOfLine = (tc: TypedClaim) => {
    const sub = SUB_LINE.exec(tc.claim.quote);
    if (sub) {
      // "Product 60% (including AI 20%)": the 60 is the whole line, only what follows the word is a part.
      const figure = spotNumbers(0, tc.claim.quote).find((s) => tc.claim.value !== null && valuesClose(s.value, tc.claim.value));
      return !figure || figure.start >= sub.index;
    }
    const lines = slideText(tc.claim.verification.page).replace(/[^\S\n]+/g, ' ').replace(/ ?\n\s*/g, '\n').toLowerCase();
    const at = lines.replace(/\n/g, ' ').indexOf(tc.claim.quote.replace(/\s+/g, ' ').toLowerCase());
    return at > 0 && SUB_LINE_BEFORE.test(lines.slice(Math.max(0, at - 40), at));
  };
  /** How far from the left the claim's slide line starts, where the slide's layout is known. */
  const indent = (tc: TypedClaim) => {
    const page = opts.pages?.find((p) => p.page === tc.claim.verification.page);
    const at = page?.text.indexOf(tc.claim.quote) ?? -1;
    if (!page?.runs || !page.runStarts || at < 0) return undefined;
    const first = page.runStarts.indexOf(page.text.lastIndexOf('\n', at) + 1);
    return first < 0 ? undefined : page.runs[first];
  };
  /** An indented line is a part of the one above, when leaving such lines out is what makes the total right. */
  const withoutSubLines = (group: TypedClaim[], whole: number): TypedClaim[] => {
    const lines = group.map((tc) => ({ tc, run: indent(tc) }));
    const left = Math.min(...lines.flatMap((l) => (l.run ? [l.run.x] : [])));
    const outer = lines.filter((l) => !l.run || l.run.x <= left + 0.8 * l.run.fontSize).map((l) => l.tc);
    const sum = (list: TypedClaim[]) => list.reduce((a, tc) => a + tc.t.value, 0) / whole;
    return outer.length >= 2 && Math.abs(sum(group) - 1) > 0.02 && Math.abs(sum(outer) - 1) <= 0.02 ? outer : group;
  };
  const allShares = pick.all('use_of_funds_share').filter((tc) => tc.t.unit === 'ratio');
  const shares = allShares.filter((tc) => !isTotalRow(tc) && !isPartOfLine(tc) && !(allShares.length > 2 && Math.abs(tc.t.value - 1) < 0.001));
  const shareSums: number[] = [];
  for (const lines of breakdowns(shares)) {
    const group = withoutSubLines(lines, 1);
    const worded = group.some((s) => s.t.atLeast || s.t.atMost);
    const r = shareSum({ label: 'Use of funds', parts: group.map((s) => s.t.value), ...(worded ? { partBounds: group.map((s) => (s.t.atLeast || s.t.atMost ? intervalOf(s.t) : [s.t.value, s.t.value] as const)) } : {}) });
    if (r.verdict === 'inconsistent') shareSums.push((r.result as { sum: number }).sum);
    runs.push({ ...run(r, group, 'share_sum'), subject: 'shares' });
  }
  const raise = pick.one('raise_amount');
  const allAmounts = pick.all('use_of_funds_amount').filter(isMoney);
  const amounts = allAmounts.filter((tc) => !isTotalRow(tc) && !isPartOfLine(tc) && !(allAmounts.length > 2 && isMoney(raise) && Math.abs(tc.t.value - raise!.t.value) <= 0.005 * raise!.t.value));
  if (isMoney(raise) && !raise!.t.range) {
    for (const lines of breakdowns(amounts)) {
      if (!sameCurrency(raise, ...lines)) continue;
      const group = withoutSubLines(lines, raise!.t.value);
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

  /** The money sign the figures behind a check are written with. */
  const signOf = (r: ToolRun): string => {
    const used = tcs.filter((tc) => r.claimIds.includes(tc.claim.id));
    const text = used.length ? used.map((tc) => tc.claim.quote).join(' ') : r.pages.map(slideText).join(' ');
    return moneySign(text, used.map((tc) => tc.t.unit));
  };
  for (const r of runs) {
    // A figure code restated per month is not on the slide, so nothing is solved for from it.
    if (usable.some((tc) => tc.converted && r.claimIds.includes(tc.claim.id))) {
      const result = { ...r.result, implied: r.result.implied.map((i) => (i.key === 'implied_monthly_burn' ? { key: i.key, label: i.label, value: i.value, unit: i.unit } : i)) };
      delete result.needed;
      r.result = result;
    }
    r.result = inCurrency(r.result, signOf(r));
  }

  const findings: Finding[] = [];
  const passed: ToolRun[] = [];
  for (const r of runs) {
    const v = r.result.verdict;
    if (v === 'inconsistent' || v === 'aggressive') {
      findings.push({
        id: '',
        category: r.category,
        // An assumed input (a margin the deck never states) never makes a finding serious.
        severity: r.result.assumed ? 'medium' : assignSeverity({ origin: 'rules', category: r.category, verdict: v, grounded: true }),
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

  // Sound sums, weak business: LTV:CAC under 3 or a payback over two years, said once and quietly.
  if (!findings.some((f) => f.category === 'unit_economics')) {
    for (const r of weak) {
      const { ltvCac: ratio, paybackMonths: payback } = r.result.result;
      const said = [
        ...(ratio !== undefined && ratio < LTV_CAC_FLOOR ? [`an LTV:CAC of ${ratio.toFixed(1)}× (${LTV_CAC_FLOOR}× is the usual floor)`] : []),
        ...(payback !== undefined && payback > PAYBACK_CEILING ? [`a CAC payback of ${payback.toFixed(1)} months (over ${PAYBACK_CEILING} is slow)`] : []),
      ];
      if (!said.length) continue;
      findings.push({
        id: '',
        category: 'unit_economics',
        severity: 'low',
        origin: 'rules',
        verdict: 'flag',
        title: 'Weak unit economics',
        explanation: `The slide's own figures give ${said.join(' and ')}.`,
        claimIds: r.claimIds,
        pages: r.pages,
        tool: r.result.tool,
        working: r.result.working,
        implied: [],
        grounded: true,
      });
      break;
    }
  }

  // Cross-slide conflicts.
  const byId = new Map(claims.map((c) => [c.id, c]));
  for (const c of findConflicts(claims, notCompared)) {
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

  return { findings, passed, ambiguous: [...pick.ambiguous], runs, notCompared: [...new Set(notCompared)] };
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
