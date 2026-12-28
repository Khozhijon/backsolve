import type { VerifiedClaim } from '../schema/claim';
import { parsePeriod } from './normalise';

/**
 * Whether two figures can be told to be of one thing, from their own words: the period they state, what
 * they measure, and whether one is a past milestone. When code cannot tell, the answer is no.
 */

const words = (c: VerifiedClaim) => `${c.quote} ${c.statement}`;

/** A first year is written in full, with an apostrophe or after FY: "2012–2019", "‘12 – ’19", "2021-24". */
const SPAN = /(?:\b(?:FY|CY)\s?)?(?<![\d$€£,.])((?:19|20)\d{2}|['’‘]\d{2}|(?<=(?:FY|CY)\s?)\d{2})[AEFP]?\s*(?:[-–—]|\bto\b|\bthrough\b)\s*(?:(?:FY|CY)\s?)?((?:19|20)\d{2}|['’‘]?\d{2})(?![\d%,.]\d|\d|%)/i;
const fullYear = (y: string) => {
  const d = y.replace(/\D/g, '');
  return d.length === 2 ? 2000 + Number(d) : Number(d);
};

/** The first and last year a claim states for itself. */
export function yearSpan(c: VerifiedClaim): [number, number] | null {
  for (const text of [c.period ?? '', c.quote]) {
    const m = SPAN.exec(text);
    if (!m) continue;
    const [a, b] = [fullYear(m[1]!), fullYear(m[2]!)];
    if (b > a) return [a, b];
  }
  return null;
}

/** The dated period a claim states, as a key; null when it states none. */
export function statedPeriod(c: VerifiedClaim): string | null {
  const span = yearSpan(c);
  if (span) return span.join('-');
  const p = parsePeriod(c.period) ?? parsePeriod(c.quote);
  return p?.year ? [p.year, p.quarter ?? '', p.half ?? '', p.month ?? ''].join('.') : null;
}

const FILLER = new Set(
  ('growth grow grew grown grows growing cagr yoy mom qoq year years yearly annual annually month months monthly quarter quarterly over ' +
    'increase increased increases rate of in the an our we is was are be by from to for on at and or per fy cy compound estimated expected').split(' '),
);
/** What a rate or target is of: the quote's words without figures, periods and growth words. */
function scope(c: VerifiedClaim): string {
  const found = c.quote.toLowerCase().match(/[a-z]{2,}/g) ?? [];
  return [...new Set(found.filter((w) => !FILLER.has(w)).map((w) => w.replace(/s$/, '')))].sort().join(' ');
}

/** Both state the same period, and name the same thing. */
export function samePeriodAndScope(a: VerifiedClaim, b: VerifiedClaim): boolean {
  const [p, s] = [statedPeriod(a), scope(a)];
  return p !== null && p === statedPeriod(b) && s !== '' && s === scope(b);
}

export function isGrowthRate(c: VerifiedClaim): boolean {
  if (c.unit !== 'percent' && c.unit !== 'multiple') return false;
  return /growth|cagr|(?:^|_)(?:yoy|mom|qoq)(?:_|$)/i.test(c.metric) || /\b(?:cagr|growth|grow\w*|grew|yoy)\b/i.test(c.quote);
}

/** A figure from the company's past: a pledge, a starting point, money already raised. */
const MILESTONE =
  /\b(?:pledged|(?:just|has|have|had|we|we've|we’ve) raised|raised to date|(?:started|began|launched)(?: out)? (?:with|at|as)|at launch|originally|initially|back (?:in|then)|last (?:year|month)|previous(?:ly)?|formerly|used to)\b/i;
export const isMilestone = (c: VerifiedClaim) => MILESTONE.test(words(c));

const ASK = /\b(?:rais(?:e|es|ing)|seek(?:s|ing)?|ask(?:ing)?|(?:pre-)?seed|series [a-d]|round|safe)\b/i;
const PAST_RAISE = /(?<!\bto be )\braised\b|\b(?:closed|secured|received|pledged|backed|previous(?:ly)?|prior|last (?:round|year)|to date|so far|already|since)\b/i;
export const isPastRaise = (c: VerifiedClaim) => PAST_RAISE.test(words(c));
/** The raise the company is asking for now. */
export const isCurrentAsk = (c: VerifiedClaim) => ASK.test(words(c)) && !isPastRaise(c);

/** An increment, a part or a running total is not a point of a yearly series. */
export const NOT_A_POINT = /\b(?:incremental|acquired|acquisitions?|cumulative|to date|segment|pipeline|added|additional|net new|synerg\w*|uplift)\b|\bm&a\b/i;

/** Counts and amounts further apart than this are two different things. */
export const DIFFERENT_THINGS = 20;

// ---- A stated growth rate and the series that could back it ----

const NOT_SUBJECT = new Set('growth grow cagr yoy mom qoq rate forecast target projected projection historical historic annual annualised annualized yearly monthly compound percent pct total count'.split(' '));
const SAME_WORD: Record<string, string> = { sales: 'revenue', subscriber: 'customer', subscribers: 'customer', customers: 'customer', members: 'customer', member: 'customer', clients: 'customer', client: 'customer', users: 'user' };

/** "forecast_customer_count_cagr" → "customer"; "subscription_revenue" stays itself; "growth_cagr" → "". */
export function seriesKey(metric: string): string {
  return metric
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter((w) => w && !NOT_SUBJECT.has(w))
    .map((w) => SAME_WORD[w] ?? w)
    .join('_');
}

const NAMED = /(?:\b([a-z]+)[ -])?\b(revenue|sales|arr|mrr|gmv|bookings|subscribers?|customers?|members?|clients?|users?|ebitda|profit)\b/gi;
/** Words before a measure that leave it the whole measure; any other ("usage", "Europe") narrows it. */
const WHOLE = new Set('total our the a an of in and with for to is are was on at cagr growth yoy annual annualised annualized compound projected forecast forecasted expected estimated potential historical target pf year'.split(' '));

/** What a rate says it measures: "" when its words name nothing, null when they disagree. */
export function rateSubject(c: VerifiedClaim): string | null {
  const keyed = seriesKey(c.metric);
  const named = [...new Set([...c.quote.matchAll(NAMED)].map((m) => seriesKey(`${m[1] && !WHOLE.has(m[1].toLowerCase()) ? m[1] : ''} ${m[2]!}`)))];
  if (named.length > 1) return null;
  const said = named[0] ?? '';
  if (keyed && said && keyed !== said) return null;
  return keyed || said;
}
