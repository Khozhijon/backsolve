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
  paying_customers: 'customer_count',
  raise: 'raise_amount',
  round_size: 'raise_amount',
};

/**
 * A target, forecast, benchmark or competitor figure is not a second statement of the company's own
 * number, even when the Reader gave it the same metric key. Only the statement's wording is checked.
 */
const NOT_ACTUAL = /\b(targets?|goals?|forecasts?|projected|projections?|benchmarks?|medians?|industry|competitors?|average restaurant)\b|^(target|forecast|industry|competitor)_/i;
const isNotActual = (c: VerifiedClaim) => NOT_ACTUAL.test(c.statement) || NOT_ACTUAL.test(c.metric);

export function canonicalMetric(metric: string): string {
  const k = metric.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ALIASES[k] ?? k;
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

function agrees(a: TypedValue, b: TypedValue): boolean {
  const inRange = (x: TypedValue, y: number) => x.range && y >= x.range.low * (1 - CONSISTENCY_BAND) && y <= x.range.high * (1 + CONSISTENCY_BAND);
  if (a.range || b.range) return Boolean(inRange(a, b.value) || inRange(b, a.value));
  if (a.atLeast && b.value >= a.value * (1 - CONSISTENCY_BAND)) return true;
  if (b.atLeast && a.value >= b.value * (1 - CONSISTENCY_BAND)) return true;
  const band = a.approx || b.approx ? APPROX_BAND : CONSISTENCY_BAND;
  const denom = Math.max(Math.abs(a.value), Math.abs(b.value));
  return denom === 0 || Math.abs(a.value - b.value) / denom <= band;
}

export function findConflicts(claims: VerifiedClaim[]): Conflict[] {
  const typed = claims
    .filter((c) => c.verification.status !== 'rejected')
    .map((c) => ({ c, t: normaliseClaim(c), metric: canonicalMetric(c.metric) }))
    .filter((x): x is { c: VerifiedClaim; t: TypedValue; metric: string } => x.t !== null);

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
      // Two targets or benchmarks are the same statement only when the slides give them the same period in the same words.
      if (isNotActual(a.c) && periodWords(a.c) !== periodWords(b.c)) continue;
      if (agrees(a.t, b.t)) continue;
      // Report each distinct pair of values once per metric.
      const key = `${a.metric}:${[a.t.value, b.t.value].sort().join('|')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const denom = Math.max(Math.abs(a.t.value), Math.abs(b.t.value));
      const gap = Math.abs(a.t.value - b.t.value) / denom;
      const show = (t: TypedValue) => (t.unit === 'ratio' ? fmtPct(t.value) : fmtNum(t.value));
      conflicts.push({
        metric: a.metric,
        claimIds: [a.c.id, b.c.id],
        pages: [a.c.verification.page, b.c.verification.page],
        values: [a.t.value, b.t.value],
        gap,
        explanation: `${a.metric.toUpperCase()} is ${show(a.t)} on p.${a.c.verification.page} but ${show(b.t)} on p.${b.c.verification.page} (${fmtPct(gap)} apart).`,
      });
    }
  }
  return conflicts;
}
