import type { VerifiedClaim } from '../schema/claim';
import { CONSISTENCY_BAND, fmtNum, fmtPct } from '../tools/calculators';
import { normaliseClaim, type Period, type TypedValue } from './normalise';
import { burnMonths } from './units';
import { DIFFERENT_THINGS, isCurrentAsk, isGrowthRate, isMilestone, isPastRaise, samePeriodAndScope, sameScope } from './same-thing';

/**
 * Consistency check (deterministic): the same metric stated with different
 * values on different slides, for the same period. Only verified claims take
 * part; "~" values get a wider band; ranges and "10K+" lower bounds conflict
 * only when the other value falls outside them. The Reader's key alone does not
 * prove two figures are of one thing, so a conflict is serious only for
 * company-level figures code understands, each stated once on its slide.
 */

/** Band for values marked approximate ("~$2M"). */
export const APPROX_BAND = 0.1;

/** Metric keys the Reader may use for the same quantity. */
const ALIASES: Record<string, string> = {
  annual_recurring_revenue: 'arr',
  monthly_recurring_revenue: 'mrr',
  customer_acquisition_cost: 'cac',
  lifetime_value: 'ltv',
  total_addressable_market: 'tam',
  serviceable_addressable_market: 'sam',
  serviceable_available_market: 'sam',
  serviceable_obtainable_market: 'som',
  monthly_churn: 'churn_monthly',
  churn: 'churn_monthly',
  customers: 'customer_count',
  raise: 'raise_amount',
  round_size: 'raise_amount',
};

/**
 * A target, forecast, benchmark or competitor figure is not a second statement of the company's own
 * number, even when the Reader gave it the same metric key. Only the statement's wording is checked.
 */
const NOT_ACTUAL = /\b(targets?|goals?|forecasts?|projected|projections?|benchmarks?|medians?|industry|competitors?|average restaurant)\b|^(target|forecast|industry|competitor)_/i;
const isNotActual = (c: VerifiedClaim) => NOT_ACTUAL.test(c.statement) || NOT_ACTUAL.test(c.metric);

/**
 * A number in a team bio ("ran finance for a 40-location group") is about a person's past, not a second
 * statement of the company's own figure. Team size is the exception: the team slide does state it.
 */
const TEAM_SIZE = /^(?:headcount|team_size|employees|employee_count|fte|ftes)$/;
const isBioFigure = (c: VerifiedClaim, metric: string) => c.kind === 'team' && !TEAM_SIZE.test(metric);

/** Company-level figures code understands: only these can disagree seriously. Any other label is the Reader's own. */
const COMPANY_FIGURE =
  /^(?:arr|mrr|(?:net_)?revenue(?:_monthly|_quarterly|_annual)?|gmv|customer_count|paying_customers|paying_users|active_users|users|arpu(?:_monthly|_annual)?|acv|unit_price|price(?:_monthly|_annual)?|gross_margin|cac|ltv|ltv_cac|churn_monthly|churn_annual|retention_rate|net_revenue_retention|cash|burn(?:_monthly)?|runway_months|payback_months|raise_amount|use_of_funds_(?:share|amount)|tam|sam|som|headcount|team_size)$/;

const MARKET_SIZE = /^(?:tam|sam|som)$/;
const MARKET_WORDS = /\b(?:tam|sam|som|markets?|addressable|obtainable|serviceable)\b/i;
const LOSS_OR_SPEND = /\b(?:los[et]s?|losing|loss(?:es)?|wast\w*|spen[dt]s?|spending|costs?)\b/i;
/** A loss or a spend figure filed under a market size is not one. A bare "$2B" is read by the Reader's sentence. */
const speaksOfMarket = (c: VerifiedClaim) => MARKET_WORDS.test(c.quote) || (!LOSS_OR_SPEND.test(c.quote) && MARKET_WORDS.test(c.statement));

const OWN = /\b(?:[Oo]ur|OUR|[Ww]e|WE)\b/;
const WHOLE_MARKET = /\b(?:industry|market|nationwide|nationally|worldwide|globally)\b/i;
/** "9,600 chairs" across a market against "our 310 chairs": two different counts. */
function marketAgainstOwn(a: VerifiedClaim, b: VerifiedClaim): boolean {
  const [own, other] = OWN.test(a.quote) ? [a, b] : [b, a];
  return OWN.test(own.quote) && !OWN.test(other.quote) && (other.kind === 'market_size' || WHOLE_MARKET.test(other.quote));
}

/** "fell to 35 minutes" is where a figure ended up, not a second statement of where it stood. */
const AFTER_CHANGE = /\b(?:fell|falls|dropped|drops|rose|rises|reduced|cut|shrank|grew|grows|increased|decreased|improved|went)\s+to\b/i;

/** Gaps beyond this are more likely two different things than one figure misstated. */
const FAR_APART = 10;

const PER_CUSTOMER = /arpu|revenue_per/;
const SAYS_MONTHLY = /\bmonth(?:ly)?\b|\/\s?mo\b/i;
const SAYS_ANNUAL = /\b(?:annual(?:ly)?|yearly|a year|per year)\b|\/\s?(?:yr|year)\b/i;

export function canonicalMetric(metric: string): string {
  const k = metric.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ALIASES[k] ?? k;
}

/** A price for one hour, order or visit is not a monthly or yearly revenue per customer. */
const PER_UNIT = /(?:\bper|\/)\s?(?:hour|session|order|transaction|booking|ride|visit|lesson)\b|\b(?:hourly|session|order|ticket|booking) (?:price|value|rate|size)\b/i;

/**
 * The metric key code works with: the Reader's key, corrected where the slide's own words show it is something else.
 * Seen on dev decks: an hourly session price keyed as monthly revenue per user, a renewal rate keyed as churn.
 */
export function claimMetric(c: Pick<VerifiedClaim, 'metric' | 'quote' | 'period'>): string {
  const k = canonicalMetric(c.metric);
  if (/arpu/.test(k) && PER_UNIT.test(`${c.quote} ${c.period ?? ''}`)) return 'unit_price';
  if (/churn/.test(k) && /\b(?:renewal|retention|retained)\b/i.test(c.quote) && !/churn/i.test(c.quote)) return 'retention_rate';
  // Paying customers are not all customers: "1,200 users, free and paid" and "300 paying customers" are both right.
  if (k === 'customer_count' && /\b(?:paying|paid)\b/i.test(c.quote) && !/\b(?:free|unpaid)\b/i.test(c.quote)) return 'paying_customers';
  return k;
}

const ACRONYMS = new Set(['arr', 'mrr', 'tam', 'sam', 'som', 'cac', 'ltv', 'arpu', 'acv']);
/** A metric key in words: "runway_months" → "runway months", "arr" → "ARR". */
export function metricName(key: string): string {
  return key
    .split('_')
    .map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w))
    .join(' ');
}

export interface Conflict {
  metric: string;
  claimIds: [string, string];
  pages: [number, number];
  values: [number, number];
  gap: number;
  /** False: worth a check, but not proven to be one figure stated two ways. */
  serious: boolean;
  explanation: string;
}

function samePeriod(a: Period | null, b: Period | null): boolean {
  if (!a || !b) return a === b; // both unstated counts as "now"; one stated, one not: unknown → skip
  if (a.fiscal !== b.fiscal && a.year !== undefined && b.year !== undefined) return false;
  return a.year === b.year && a.quarter === b.quarter && a.half === b.half && a.month === b.month;
}

/** The Reader files several percentages under "gross margin"; the slide's words say which one each is. */
function marginKind(c: VerifiedClaim): string {
  const t = `${c.quote} ${c.statement}`.toLowerCase();
  if (/\bof (?:gmv|gross (?:merchandise|booking)|bookings|transaction)|\btake[- ]rate\b/.test(t)) return 'share_of_volume';
  return /\b(contribution|gross|net|operating|ebitda)\s+(?:profit\s+)?margin/.exec(t)?.[1] ?? 'unnamed';
}

/** What a use-of-funds line is for: its words without the figures. */
const lineWords = (c: VerifiedClaim) => new Set(c.quote.toLowerCase().match(/[a-z]{2,}/g) ?? []);
function sameLine(a: VerifiedClaim, b: VerifiedClaim): boolean {
  const [x, y] = [lineWords(a), lineWords(b)];
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  return small.size > 0 && [...small].every((w) => big.has(w));
}

/** Two figures of different things, although the Reader gave them one key. */
function notComparable(a: { c: VerifiedClaim; t: TypedValue }, b: { c: VerifiedClaim; t: TypedValue }, metric: string): boolean {
  if (/margin/.test(metric)) {
    const [x, y] = [marginKind(a.c), marginKind(b.c)];
    if (x === 'share_of_volume' || y === 'share_of_volume' ? x !== y : x !== 'unnamed' && y !== 'unnamed' && x !== y) return true;
  }
  if (/use_of_funds/.test(metric)) return !sameLine(a.c, b.c);
  // A quarter's burn is not a month's.
  if (/burn/.test(metric) && burnMonths(a.c, a.t) !== burnMonths(b.c, b.t)) return true;
  // A quarter's revenue is not a year's.
  if (/revenue|gmv|bookings|sales/.test(metric) && !a.t.runRate && !b.t.runRate && a.t.cadence && b.t.cadence && a.t.cadence !== b.t.cadence) return true;
  return false;
}

function agrees(a: TypedValue, b: TypedValue): boolean {
  const inRange = (x: TypedValue, y: number) => x.range && y >= x.range.low * (1 - CONSISTENCY_BAND) && y <= x.range.high * (1 + CONSISTENCY_BAND);
  if (a.range || b.range) return Boolean(inRange(a, b.value) || inRange(b, a.value));
  if (a.atLeast && b.value >= a.value * (1 - CONSISTENCY_BAND)) return true;
  if (b.atLeast && a.value >= b.value * (1 - CONSISTENCY_BAND)) return true;
  if (a.atMost && b.value <= a.value * (1 + CONSISTENCY_BAND)) return true;
  if (b.atMost && a.value <= b.value * (1 + CONSISTENCY_BAND)) return true;
  const band = a.approx || b.approx ? APPROX_BAND : CONSISTENCY_BAND;
  const denom = Math.max(Math.abs(a.value), Math.abs(b.value));
  return denom === 0 || Math.abs(a.value - b.value) / denom <= band;
}

/** "$17.3M run-rate" on one slide and "monthly $1.44M" on another are one figure. */
function sameOnceAnnualised(a: TypedValue, b: TypedValue): boolean {
  const yearly = (v: TypedValue) => v.runRate || v.cadence === 'annual';
  const [year, month] = yearly(a) && !yearly(b) ? [a, b] : [b, a];
  return yearly(year) && !yearly(month) && month.cadence === 'monthly' && agrees(year, { ...month, value: month.value * 12 });
}

interface Stated {
  c: VerifiedClaim;
  t: TypedValue;
  metric: string;
}

/** One figure said two ways: within the band, a run-rate and its month, or a customer's year and month. */
function sameFigure(a: Stated, b: Stated): boolean {
  if (agrees(a.t, b.t) || sameOnceAnnualised(a.t, b.t)) return true;
  // The Reader sometimes files a yearly revenue per customer as monthly. Two slides that both say "a month", or
  // both "a year", speak of the same span, so there twelve times apart is a real gap.
  const both = (re: RegExp) => re.test(a.c.quote) && re.test(b.c.quote);
  if (!PER_CUSTOMER.test(a.metric) || both(SAYS_MONTHLY) || both(SAYS_ANNUAL)) return false;
  return agrees(a.t, { ...b.t, value: b.t.value * 12 }) || agrees(b.t, { ...a.t, value: a.t.value * 12 });
}

/** Whether two claims speak of the same metric, in the same unit and period, so that their values can be compared. */
function comparable(a: Stated, b: Stated): boolean {
  return sameScope(a.c, b.c) && comparableButForScope(a, b);
}

function comparableButForScope(a: Stated, b: Stated): boolean {
  if (a.metric !== b.metric || a.t.unit !== b.t.unit) return false;
  if (isNotActual(a.c) !== isNotActual(b.c)) return false; // an actual figure against a target or benchmark
  if (!samePeriod(a.t.period, b.t.period)) return false;
  if (notComparable(a, b, a.metric)) return false;
  if (a.t.historic || b.t.historic) return false;
  return speakOfOneThing(a, b);
}

const UNITLESS_SHARE = new Set(['ratio', 'multiple']);
const farBeyond = (a: TypedValue, b: TypedValue) => {
  const [low, big] = [a.value, b.value].map(Math.abs).sort((x, y) => x - y) as [number, number];
  return !UNITLESS_SHARE.has(a.unit) && big > low * DIFFERENT_THINGS;
};

/** What the two figures' own words allow: no verdict across history and today, or across unstated periods or scopes. */
function mayDisagree(a: Stated, b: Stated): boolean {
  return sameScope(a.c, b.c) && speakOfOneThing(a, b);
}

function speakOfOneThing(a: Stated, b: Stated): boolean {
  const raises = [a, b].filter((x) => x.metric === 'raise_amount');
  if (raises.length === 2) return isCurrentAsk(a.c) && isCurrentAsk(b.c);
  if (raises.some((x) => isPastRaise(x.c))) return false;
  if (isMilestone(a.c) !== isMilestone(b.c)) return false;
  // Rates of growth and targets need the same stated period and scope on both slides.
  if (isGrowthRate(a.c) || isGrowthRate(b.c) || isNotActual(a.c) || isNotActual(b.c)) return samePeriodAndScope(a.c, b.c);
  return true;
}

/** The same test for two claims the Auditor, not this check, set against each other. */
export function mayConflict(x: VerifiedClaim, y: VerifiedClaim): boolean {
  const [a, b] = [x, y].map((c) => ({ c, t: normaliseClaim(c), metric: claimMetric(c) })) as [Stated, Stated];
  if (x.verification.scale === null || y.verification.scale === null) return false;
  if (!a.t || !b.t) return true; // words, not figures: the Auditor's reading
  if (a.t.unit !== b.t.unit) return true;
  return !farBeyond(a.t, b.t) && mayDisagree(a, b);
}

/** `notCompared` collects the pairs that differ but may not be one figure, for "what was not checked". */
export function findConflicts(claims: VerifiedClaim[], notCompared: string[] = []): Conflict[] {
  const typed = claims
    .filter((c) => c.verification.status !== 'rejected')
    .map((c) => ({ c, t: normaliseClaim(c), metric: claimMetric(c) }))
    .filter((x): x is Stated => x.t !== null && !isBioFigure(x.c, x.metric));

  /** Every value a claim's slide gives for the same metric and period: a table, segments or cohorts give several. */
  const onItsSlide = (a: Stated) => typed.filter((x) => x === a || (x.c.verification.page === a.c.verification.page && comparable(a, x)));
  const severalValues = (list: Stated[]) => list.some((x) => list.some((y) => !sameFigure(x, y)));

  const conflicts: Conflict[] = [];
  const seen = new Set<string>();
  const skipped = new Set<string>();
  const skip = (a: Stated, b: Stated, why: string) => {
    if (skipped.has(a.metric)) return;
    skipped.add(a.metric);
    notCompared.push(`${metricName(a.metric)} (slides ${a.c.verification.page} and ${b.c.verification.page}: ${why})`);
  };
  for (let i = 0; i < typed.length; i++) {
    for (let j = i + 1; j < typed.length; j++) {
      const a = typed[i]!;
      const b = typed[j]!;
      if (a.c.verification.page === b.c.verification.page) continue; // one slide repeating itself is a layout matter
      if (!comparableButForScope(a, b) || sameFigure(a, b) || farBeyond(a.t, b.t)) continue;
      if (!sameScope(a.c, b.c)) {
        skip(a, b, 'their words may mean different things');
        continue;
      }
      // A slide with several values has no single figure: nothing to set against the other slide.
      // (Any one of them agreeing clears it, and none agreeing proves nothing.)
      const [onA, onB] = [onItsSlide(a), onItsSlide(b)];
      if (severalValues(onA) || severalValues(onB)) {
        if (!onA.some((x) => onB.some((y) => sameFigure(x, y)))) skip(a, b, 'one slide gives several values');
        continue;
      }
      if (MARKET_SIZE.test(a.metric) && !(speaksOfMarket(a.c) && speaksOfMarket(b.c))) continue;
      if (a.t.unit === 'count' && marketAgainstOwn(a.c, b.c)) continue;
      const company = COMPANY_FIGURE.test(a.metric);
      const [low, big] = [a.t.value, b.t.value].map(Math.abs).sort((x, y) => x - y) as [number, number];
      const farApart = big > low * FAR_APART;
      if (!company && (farApart || AFTER_CHANGE.test(a.c.quote) !== AFTER_CHANGE.test(b.c.quote))) continue;
      // Report each distinct pair of values once per metric.
      const key = `${a.metric}:${[a.t.value, b.t.value].sort().join('|')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const denom = Math.max(Math.abs(a.t.value), Math.abs(b.t.value));
      const gap = Math.abs(a.t.value - b.t.value) / denom;
      const sign = /€/.test(a.c.quote) || a.t.unit === 'eur' ? '€' : /£/.test(a.c.quote) || a.t.unit === 'gbp' ? '£' : a.t.unit === 'usd' ? '$' : '';
      const show = (t: TypedValue) => (t.unit === 'ratio' ? fmtPct(t.value) : `${sign}${fmtNum(t.value)}`);
      const name = metricName(a.metric).replace(/^./, (ch) => ch.toUpperCase());
      conflicts.push({
        metric: a.metric,
        claimIds: [a.c.id, b.c.id],
        pages: [a.c.verification.page, b.c.verification.page],
        values: [a.t.value, b.t.value],
        gap,
        serious: company && !farApart,
        explanation: `${name} is ${show(a.t)} on p.${a.c.verification.page} but ${show(b.t)} on p.${b.c.verification.page} (${fmtPct(gap)} apart).`,
      });
    }
  }
  return conflicts;
}
