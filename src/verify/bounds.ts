/**
 * Bounds (code, no model). "18+ months", "<2%", "at least", "under", "~" and "16–18" are not single values:
 * a check may only speak when nothing the slide allows would make the claim true.
 */

/** Lowest and highest value a figure's own words allow. */
export type Interval = readonly [number, number];
/** Intervals by calculator input; an input that is not listed is exactly its value. */
export type Bounds = Partial<Record<string, Interval>>;

/** How far "~" and "about" reach. The consistency check uses the same band. */
export const APPROX_BAND = 0.1;

export interface Qualifier {
  atLeast?: boolean;
  atMost?: boolean;
  approx?: boolean;
}

// Negated forms first: "no more than" holds "more than".
const NOT_MORE = /(?:\bno|\bnot)\s+(?:more|greater|higher|longer)\s+than\s*$/i;
const NOT_LESS = /(?:\bno|\bnot)\s+(?:less|fewer|lower|shorter)\s+than\s*$/i;
const AT_MOST = /(?:\b(?:under|below|less than|fewer than|at most|up to|max(?:imum)?(?: of)?|max\.|within)|<\s?=?|≤|⩽)\s*$/i;
const AT_LEAST = /(?:\b(?:at least|more than|over|above|min(?:imum)? of|at minimum|upwards of|in excess of|exceeding|north of)|(?<![-=])>\s?=?|≥|⩾)\s*$/i;
const APPROX = /(?:\b(?:about|around|approximately|approx\.?|roughly|circa|nearly|almost)|[~≈])\s*$/i;
// A "+" counts only glued to the unit ("18 months+"): spaced, it is a sum. Glued to the figure, the spotter has it.
const OR_MORE = /^(?:\s?(?:months?|years?|days?|weeks?)\+|\s?(?:(?:months?|years?|days?|weeks?)\s+)?(?:or more\b|and (?:above|up)\b|or (?:higher|above)\b|minimum\b|at least\b))/i;
const OR_LESS = /^\s?(?:(?:months?|years?|days?|weeks?)\s+)?(?:or (?:less|fewer|under|below|lower)\b|max(?:imum)?\b|at most\b|and under\b)/i;

/** What the words just before and just after a figure say about it. */
export function qualifier(before: string, after: string): Qualifier {
  const approx = APPROX.test(before);
  if (NOT_MORE.test(before)) return { atMost: true, approx };
  if (NOT_LESS.test(before)) return { atLeast: true, approx };
  if (AT_MOST.test(before) || OR_LESS.test(after)) return { atMost: true, approx };
  if (AT_LEAST.test(before) || OR_MORE.test(after)) return { atLeast: true, approx };
  return { approx };
}

export interface Bounded {
  value: number;
  approx?: boolean;
  atLeast?: boolean;
  atMost?: boolean;
  range?: { low: number; high: number };
}

export function intervalOf(t: Bounded): Interval {
  if (t.range) return [t.range.low, t.range.high];
  if (t.atLeast) return [t.value, Infinity];
  if (t.atMost) return [t.value < 0 ? -Infinity : 0, t.value];
  if (t.approx) {
    const slack = Math.abs(t.value) * APPROX_BAND;
    return [t.value - slack, t.value + slack];
  }
  return [t.value, t.value];
}

export const isBounded = (t: Bounded): boolean => Boolean(t.range || t.atLeast || t.atMost || t.approx);

export const at = (bounds: Bounds | undefined, key: string, value: number): Interval => bounds?.[key] ?? [value, value];

/**
 * The two values to hold against each other: the one the claim allows and the one the inputs allow that are
 * closest. Where the two overlap they are the same number, and no tolerance test can fail.
 */
export function closest(claim: Interval, computed: Interval): [number, number] {
  if (claim[1] < computed[0]) return [claim[1], computed[0]];
  if (claim[0] > computed[1]) return [claim[0], computed[1]];
  const both = Math.max(claim[0], computed[0]);
  return [both, both];
}

/** "at least " or "at most " in front of a claimed figure; nothing for an exact one. */
export function quantifier(i: Interval): string {
  if (i[0] === i[1]) return '';
  if (i[1] === Infinity) return 'at least ';
  return i[0] === 0 || i[0] === -Infinity ? 'at most ' : 'about ';
}
