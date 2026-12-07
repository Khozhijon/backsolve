import type { PageText } from '../ingest/types';
import type { Claim, Verification } from '../schema/claim';
import { normalize, normalizeWithMap } from './normalize-text';
import { spotNumbers } from './spotter';

/**
 * Quote verifier + value grounding (deterministic). The Reader must copy each
 * quote from the slide; code checks it is really there, and that the number
 * the Reader extracted is really written inside that quote. Anything else is
 * rejected and kept in the trace, never in the report.
 */

/**
 * Fuzzy match: every number token of the quote must be in one window of the
 * page, and at least this share of all its tokens (words may differ a little,
 * numbers may not).
 */
export const FUZZY_MIN_OVERLAP = 0.8;
/** Fuzzy matching needs at least this many tokens; shorter quotes must match exactly. */
export const FUZZY_MIN_TOKENS = 4;
/** Relative tolerance when comparing the claimed value with a number in the quote. */
export const VALUE_REL_TOLERANCE = 0.005;
/** The Reader sometimes cites the neighbouring slide; we search this many pages either side. */
export const PAGE_SLACK = 1;

interface Located {
  status: 'exact' | 'fuzzy';
  start: number;
  end: number;
  score: number;
}

interface Tok {
  t: string;
  start: number; // offset in the original page text
  end: number;
}

function tokenize(original: string): Tok[] {
  const { text, map } = normalizeWithMap(original);
  const out: Tok[] = [];
  for (const m of text.matchAll(/[$€£]?\d[\d.,]*[%a-z]*|[a-z]+/g)) {
    const s = m.index;
    const e = s + m[0].length - 1;
    out.push({ t: m[0], start: map[s]!, end: map[e]! + 1 });
  }
  return out;
}

export function locateQuote(page: PageText, quote: string): Located | null {
  const q = normalize(quote);
  if (q.length === 0) return null;
  const { text, map } = normalizeWithMap(page.text);
  const at = text.indexOf(q);
  if (at >= 0) return { status: 'exact', start: map[at]!, end: map[at + q.length - 1]! + 1, score: 1 };

  const qTokens = tokenize(quote).map((t) => t.t);
  if (qTokens.length < FUZZY_MIN_TOKENS) return null;
  const qNumbers = qTokens.filter((t) => /\d/.test(t));
  const pTokens = tokenize(page.text);
  let best: Located | null = null;
  for (let len = Math.max(1, qTokens.length - 1); len <= qTokens.length + 2; len++) {
    for (let i = 0; i + len <= pTokens.length; i++) {
      const window = pTokens.slice(i, i + len);
      const wTokens = window.map((w) => w.t);
      const score = overlap(qTokens, wTokens);
      if (score < FUZZY_MIN_OVERLAP || (best && score <= best.score)) continue;
      if (overlap(qNumbers, wTokens) === 1) {
        best = { status: 'fuzzy', start: window[0]!.start, end: window[len - 1]!.end, score };
      }
    }
  }
  return best;
}

/**
 * A table cell quoted as "row label + value" ("Revenue $1.4M"): in the text layer the other columns sit
 * between the two, so no substring matches. Accepted when the label is the whole start of a line, the rest
 * of that line is numbers (a table row), the value is one of them and, when the claim names a year and the
 * table has a header row of years, it sits in that year's column. `value*` is the quoted cell alone.
 */
export function locateTableCell(page: PageText, quote: string, period: string | null = null): (Located & { valueStart: number }) | null {
  const q = tokenize(quote).map((t) => t.t);
  const cell = q.at(-1);
  const label = q.slice(0, -1);
  if (!cell || !/\d/.test(cell) || label.length === 0 || label.some((t) => /\d/.test(t))) return null;
  const year = period ? /(?:19|20)\d\d/.exec(period)?.[0] : undefined;
  let offset = 0;
  const lines = page.text.split('\n').map((text) => {
    const line = { offset, tokens: tokenize(text) };
    offset += text.length + 1;
    return line;
  });
  for (const [i, line] of lines.entries()) {
    const cells = line.tokens.slice(label.length);
    if (cells.length < 2 || !label.every((t, k) => line.tokens[k]?.t === t) || !cells.every((c) => /\d/.test(c.t))) continue;
    // The nearest line above with one year per column is the header.
    const header = lines
      .slice(0, i)
      .reverse()
      .map((l) => l.tokens.flatMap((t) => /(?:19|20)\d\d/.exec(t.t)?.[0] ?? []))
      .find((years) => years.length === cells.length);
    const hits = cells.map((c, k) => ({ c, k })).filter(({ c }) => c.t === cell);
    const hit = year && header ? hits.find(({ k }) => header[k] === year) : hits.length === 1 ? hits[0] : undefined;
    if (!hit) continue;
    return { status: 'fuzzy', start: line.offset + line.tokens[0]!.start, end: line.offset + hit.c.end, score: 1, valueStart: line.offset + hit.c.start };
  }
  return null;
}

/** Share of `quote` tokens found in `window` (multiset, order-insensitive). */
function overlap(quote: string[], window: string[]): number {
  if (quote.length === 0) return 1;
  const pool = new Map<string, number>();
  for (const w of window) pool.set(w, (pool.get(w) ?? 0) + 1);
  let hit = 0;
  for (const q of quote) {
    const n = pool.get(q) ?? 0;
    if (n > 0) {
      hit++;
      pool.set(q, n - 1);
    }
  }
  return hit / quote.length;
}

export function valuesClose(a: number, b: number, tol = VALUE_REL_TOLERANCE): boolean {
  if (a === b) return true;
  return Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b));
}

const ONE: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4 };
const PART: Record<string, number> = { half: 2, third: 3, quarter: 4, fourth: 4, fifth: 5, tenth: 10 };

/** Shares written in words: "1 in 4", "a third", "two thirds", "half of". Returned as fractions. */
export function sharesInWords(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\b(\d{1,3}) (?:in|out of) (?:every )?(\d{1,3})\b/gi)) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (b > 1 && a <= b) out.push(a / b);
  }
  for (const m of text.matchAll(/\b(a|an|one|two|three|four)[ -](half|third|quarter|fourth|fifth|tenth)s?\b/gi)) {
    out.push(ONE[m[1]!.toLowerCase()]! / PART[m[2]!.toLowerCase()]!);
  }
  if (/\bhalf (?:of|the)\b/i.test(text)) out.push(0.5);
  return out;
}

/** True when the claimed value is written in `text` (allowing 42% ↔ 0.42). */
export function valueInText(value: number, unit: Claim['unit'], text: string): boolean {
  const spans = spotNumbers(0, text);
  // "a third" is read by the model as 33 or 0.33; both round the same share.
  if ((unit === 'percent' || unit === 'none') && sharesInWords(text).some((x) => valuesClose(x, value, 0.02) || valuesClose(x * 100, value, 0.02))) return true;
  return spans.some((s) => {
    if (valuesClose(s.value, value)) return true;
    if (unit === 'percent' || s.kind === 'percent') {
      return valuesClose(s.value / 100, value) || valuesClose(s.value, value / 100);
    }
    return false;
  });
}

export function verifyClaim(claim: Claim, pages: PageText[]): Verification {
  const order = [claim.page];
  for (let d = 1; d <= PAGE_SLACK; d++) order.push(claim.page - d, claim.page + d);

  for (const n of order) {
    const page = pages[n - 1];
    if (!page) continue;
    const found = locateQuote(page, claim.quote);
    const cell = found ? null : locateTableCell(page, claim.quote, claim.period);
    const loc = found ?? cell;
    if (!loc) continue;
    // Ground the value against what is really on the slide, not the model's copy. In a table, against that one cell.
    const onSlide = page.text.slice(cell ? cell.valueStart : loc.start, loc.end);
    if (claim.value !== null && !valueInText(claim.value, claim.unit, onSlide)) {
      return { status: 'rejected', reason: 'value_not_in_quote', page: n, start: loc.start, end: loc.end, score: loc.score };
    }
    return { status: loc.status, page: n, start: loc.start, end: loc.end, score: loc.score };
  }

  // Not in the text layer. Only a slide that is mostly a picture is shown to the model as one; there a number can
  // be checked against the model's own quote and nothing more. The model's "from": "image" on its own proves
  // nothing: trusting it would let any invented figure past this check.
  const page = pages[claim.page - 1];
  if (page?.imageOnly === true) {
    if (claim.value !== null && !valueInText(claim.value, claim.unit, claim.quote)) {
      return { status: 'rejected', reason: 'value_not_in_quote', page: claim.page };
    }
    return { status: 'visual', page: claim.page };
  }
  return { status: 'rejected', reason: 'quote_not_on_page', page: claim.page };
}
