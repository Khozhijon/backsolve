import type { Claim, Verification } from '../schema/claim';
import { qualifier } from './bounds';
import { valuesClose } from './quote';
import { spotNumbers } from './spotter';

/**
 * Normaliser (deterministic): turns a verified claim into a typed value the
 * calculator tools and the consistency check can use. Percent becomes a
 * fraction; cadence (monthly / annual) and period ("Q3 2026", "FY25") are
 * parsed; ranges, "~" and "+" are kept as flags, never silently dropped.
 */

export type TypedUnit = 'usd' | 'eur' | 'gbp' | 'ratio' | 'multiple' | 'count' | 'months' | 'years' | 'none';
export type Cadence = 'monthly' | 'quarterly' | 'annual';

export interface Period {
  label: string;
  year?: number;
  quarter?: 1 | 2 | 3 | 4;
  half?: 1 | 2;
  month?: number; // 1–12
  fiscal: boolean;
}

export interface TypedValue {
  value: number;
  unit: TypedUnit;
  approx: boolean;
  /** "10K+", "at least", "over": the value is a lower bound. */
  atLeast: boolean;
  /** "under", "<", "up to": the value is an upper bound. */
  atMost: boolean;
  range?: { low: number; high: number };
  /** The starting figure of an undated change ("grew from $1M …"): not today's figure. */
  historic?: boolean;
  cadence: Cadence | null;
  period: Period | null;
  /** "run-rate" or "annualised": an extrapolation, not booked revenue. */
  runRate: boolean;
}

/** Whole words only: "margin", "market", "decision" and "separate" are not months. */
const MONTHS = ['jan(?:uary)?', 'feb(?:ruary)?', 'mar(?:ch)?', 'apr(?:il)?', 'may', 'june?', 'july?', 'aug(?:ust)?', 'sep(?:t(?:ember)?)?', 'oct(?:ober)?', 'nov(?:ember)?', 'dec(?:ember)?'].map((m) => new RegExp(`\\b${m}\\b`));
/** "may" is also a verb: it is the month only beside a day or year, after "in", "as of" and the like, or alone. */
const MAY_AS_MONTH = /^may$|\b(?:in|of|by|since|until|through|from)\s+may\b|\bmay\s*'?\d|\d(?:st|nd|rd|th)?\s+may\b/;

export function parsePeriod(input: string | null | undefined): Period | null {
  if (!input) return null;
  const s = input.trim();
  const lower = s.toLowerCase();
  const fy = /\b(?:fy|cy)\s?'?(\d{4}|\d{2})\b/i.exec(s);
  const q = /\bq([1-4])\b(?:\s*(?:fy\s?)?'?(\d{4}|\d{2})\b)?/i.exec(s);
  const h = /\bh([12])\b(?:\s*'?(\d{4}|\d{2})\b)?/i.exec(s);
  // "2026E" / "2025A" (estimate / actual / forecast / projected) are years too.
  const yearM = /\b(19|20)\d{2}(?=[AEFPaefp]?\b)/.exec(s);
  const toYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));

  const p: Period = { label: s, fiscal: Boolean(fy) || /\bfiscal\b/i.test(s) };
  if (fy) p.year = toYear(fy[1]!);
  else if (q?.[2]) p.year = toYear(q[2]);
  else if (h?.[2]) p.year = toYear(h[2]);
  else if (yearM) p.year = Number(yearM[0]);
  if (q) p.quarter = Number(q[1]) as Period['quarter'];
  if (h) p.half = Number(h[1]) as Period['half'];
  const mi = MONTHS.findIndex((m, i) => m.test(lower) && (i !== 4 || MAY_AS_MONTH.test(lower)));
  if (mi >= 0 && !q && !h) p.month = mi + 1;
  if (p.year === undefined && p.quarter === undefined && p.half === undefined && p.month === undefined && !p.fiscal) return null;
  return p;
}

export function detectCadence(...texts: Array<string | null | undefined>): Cadence | null {
  const t = texts.filter(Boolean).join(' ').toLowerCase();
  if (/\b(per month|a month|monthly|mom|m\/m|mrr)\b|\/\s?mo\b|\/\s?month\b|\bchurn_monthly\b|_monthly\b/.test(t)) return 'monthly';
  if (/\b(per quarter|quarterly|qoq)\b|_quarterly\b/.test(t)) return 'quarterly';
  if (/\b(per year|a year|annual|annually|yearly|yoy|y\/y|arr|p\.a\.)\b|\/\s?(yr|year)\b|_annual\b/.test(t)) return 'annual';
  return null;
}

const UNIT_MAP: Record<Claim['unit'], TypedUnit> = {
  usd: 'usd',
  eur: 'eur',
  gbp: 'gbp',
  percent: 'ratio',
  multiple: 'multiple',
  count: 'count',
  months: 'months',
  years: 'years',
  none: 'none',
};

/** "2 h 24 min", "1 year and 6 months": one duration in two parts. `ratio` is how many small units make a large one. */
const COMPOUND = [
  { re: /(\d+(?:\.\d+)?)\s?(?:h|hr|hrs|hours?)\s*(?:and\s+)?(\d+)\s?(?:m|min|mins|minutes?)\b/gi, ratio: 60, large: /hour|(?:^|_)hrs?(?:_|$)/, small: /(?:^|_)min(?:s|utes?)?(?:_|$)/ },
  { re: /(\d+(?:\.\d+)?)\s?(?:y|yr|yrs|years?)\s*(?:and\s+)?(\d+)\s?(?:mo|mos|months?)\b/gi, ratio: 12, large: /year|(?:^|_)yrs?(?:_|$)/, small: /(?:^|_)mo(?:s|nths?)?(?:_|$)/ },
];

/**
 * A figure that is one part of a compound duration stands for the whole of it: "2 h 24 min" is 2.4 hours, not 2.
 * The unit is the claim's own (its unit or metric key), otherwise the larger one.
 */
function wholeDuration(claim: Claim, raw: number): number {
  for (const { re, ratio, large, small } of COMPOUND) {
    // The same number elsewhere in the quote ("3 crews, 3 h 30 min each") may be the one the claim means.
    if (spotNumbers(0, claim.quote.replace(re, ' ')).some((s) => s.value === raw)) continue;
    for (const m of claim.quote.matchAll(re)) {
      const [major, minor] = [Number(m[1]), Number(m[2])];
      if (raw !== major && raw !== minor) continue;
      const total = major + minor / ratio;
      const key = `${claim.metric} ${claim.unit}`.toLowerCase().replace(/ /g, '_');
      const inSmall = small.test(key) && !large.test(claim.metric.toLowerCase());
      return Number((inSmall ? total * ratio : total).toPrecision(12));
    }
  }
  return raw;
}

/** Returns null for claims with no numeric value (they stay text-only, no calculations). */
export function normaliseClaim(claim: Claim & { verification?: Verification }): TypedValue | null {
  if (claim.value === null || !Number.isFinite(claim.value)) return null;
  const scale = claim.verification?.scale;
  if (scale === null) return null; // a table amount of unknown size
  const unit = UNIT_MAP[claim.unit];

  const spans = spotNumbers(0, claim.quote);
  const raw = claim.value;
  // Percent: the Reader may give 4 or 0.04 for "4%"; the number written in the quote decides.
  let value = raw;
  let idx = spans.findIndex((s) => valuesClose(s.value, raw));
  if (unit === 'ratio') {
    const asWritten = idx >= 0 && spans[idx]!.kind === 'percent';
    const asFractionIdx = spans.findIndex((s) => s.kind === 'percent' && valuesClose(s.value, raw * 100));
    if (asWritten) value = pct(raw);
    else if (asFractionIdx >= 0) idx = asFractionIdx;
    else if (Math.abs(raw) > 1) value = pct(raw);
  }
  const span = idx >= 0 ? spans[idx] : undefined;
  if (unit === 'count' || unit === 'months' || unit === 'years' || unit === 'none') value = wholeDuration(claim, value);
  value *= scale ?? 1;

  const words = span ? qualifier(claim.quote.slice(0, span.start), claim.quote.slice(span.end)) : {};
  const typed: TypedValue = {
    value,
    unit,
    approx: Boolean(span?.approx || words.approx),
    atLeast: !words.atMost && Boolean(span?.plus || words.atLeast),
    atMost: Boolean(words.atMost),
    cadence: detectCadence(claim.quote, claim.period, claim.metric, claim.statement),
    period: parsePeriod(claim.period) ?? parsePeriod(claim.quote),
    runRate: /\brun[\s-]?rate\b|\bannuali[sz]ed\b/i.test(`${claim.quote} ${claim.statement}`),
  };
  if (span?.before && !typed.period) typed.historic = true;
  if (span?.rangeWith !== undefined) {
    const other = spans[span.rangeWith]!;
    const a = unit === 'ratio' ? pct(span.value) : span.value;
    const b = unit === 'ratio' ? pct(other.value) : other.value;
    typed.range = { low: Math.min(a, b) * (scale ?? 1), high: Math.max(a, b) * (scale ?? 1) };
  }
  return typed;
}

/** Percent → fraction without float tails (70 → 0.7, not 0.7000000000000001). */
function pct(x: number): number {
  return Number((x / 100).toPrecision(12));
}

/** Converts a money amount to an annual figure when its cadence is known. */
export function annualise(v: TypedValue): number | null {
  if (v.cadence === 'annual') return v.value;
  if (v.cadence === 'monthly') return v.value * 12;
  if (v.cadence === 'quarterly') return v.value * 4;
  return null;
}
