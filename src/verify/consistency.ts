import type { VerifiedClaim } from '../schema/claim';
import { CONSISTENCY_BAND, fmtNum, fmtPct } from '../tools/calculators';
import { normaliseClaim, type Period, type TypedValue } from './normalise';

/**
 * Consistency check (deterministic): the same metric stated with different
 * values on different slides, for the same period. Only verified claims take
 * part; "~" values get a wider band; ranges and "10K+" lower bounds conflict
 * only when the other value falls outside them.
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
  explanation: string;
}

function samePeriod(a: Period | null, b: Period | null): boolean {
  if (!a || !b) return a === b; // both unstated counts as "now"; one stated, one not: unknown → skip
  if (a.fiscal !== b.fiscal && a.year !== undefined && b.year !== undefined) return false;
  return a.year === b.year && a.quarter === b.quarter && a.half === b.half && a.month === b.month;
}

const periodWords = (c: VerifiedClaim) => (c.period ?? '').trim().toLowerCase();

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
  // A quarter's revenue is not a year's.
  if (/revenue|gmv|bookings|sales/.test(metric) && !a.t.runRate && !b.t.runRate && a.t.cadence && b.t.cadence && a.t.cadence !== b.t.cadence) return true;
  return false;
}

function agrees(a: TypedValue, b: TypedValue): boolean {
  const inRange = (x: TypedValue, y: number) => x.range && y >= x.range.low * (1 - CONSISTENCY_BAND) && y <= x.range.high * (1 + CONSISTENCY_BAND);
  if (a.range || b.range) return Boolean(inRange(a, b.value) || inRange(b, a.value));
  if (a.atLeast && b.value >= a.value * (1 - CONSISTENCY_BAND)) return true;
  if (b.atLeast && a.value >= b.value * (1 - CONSISTENCY_BAND)) return true;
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

export function findConflicts(claims: VerifiedClaim[]): Conflict[] {
  const typed = claims
    .filter((c) => c.verification.status !== 'rejected')
    .map((c) => ({ c, t: normaliseClaim(c), metric: claimMetric(c) }))
    .filter((x): x is { c: VerifiedClaim; t: TypedValue; metric: string } => x.t !== null && !isBioFigure(x.c, x.metric));

  const conflicts: Conflict[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < typed.length; i++) {
    for (let j = i + 1; j < typed.length; j++) {
      const a = typed[i]!;
      const b = typed[j]!;
      if (a.metric !== b.metric || a.t.unit !== b.t.unit) continue;
      if (isNotActual(a.c) !== isNotActual(b.c)) continue; // an actual figure against a target or benchmark
      if (a.c.verification.page === b.c.verification.page) continue; // one slide repeating itself is a layout matter
      if (!samePeriod(a.t.period, b.t.period)) continue;
      if (notComparable(a, b, a.metric)) continue;
      if (a.t.historic || b.t.historic) continue;
      // Two targets or benchmarks are the same statement only when the slides give them the same period in the same words.
      if (isNotActual(a.c) && periodWords(a.c) !== periodWords(b.c)) continue;
      if (agrees(a.t, b.t) || sameOnceAnnualised(a.t, b.t)) continue;
      // Report each distinct pair of values once per metric.
      const key = `${a.metric}:${[a.t.value, b.t.value].sort().join('|')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const denom = Math.max(Math.abs(a.t.value), Math.abs(b.t.value));
      const gap = Math.abs(a.t.value - b.t.value) / denom;
      const show = (t: TypedValue) => (t.unit === 'ratio' ? fmtPct(t.value) : fmtNum(t.value));
      const name = metricName(a.metric).replace(/^./, (ch) => ch.toUpperCase());
      conflicts.push({
        metric: a.metric,
        claimIds: [a.c.id, b.c.id],
        pages: [a.c.verification.page, b.c.verification.page],
        values: [a.t.value, b.t.value],
        gap,
        explanation: `${name} is ${show(a.t)} on p.${a.c.verification.page} but ${show(b.t)} on p.${b.c.verification.page} (${fmtPct(gap)} apart).`,
      });
    }
  }
  return conflicts;
}
