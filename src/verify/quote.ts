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

/** True when the claimed value is written in `text` (allowing 42% ↔ 0.42). */
export function valueInText(value: number, unit: Claim['unit'], text: string): boolean {
  const spans = spotNumbers(0, text);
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
    const loc = locateQuote(page, claim.quote);
    if (!loc) continue;
    // Ground the value against what is really on the slide, not the model's copy.
    const onSlide = page.text.slice(loc.start, loc.end);
    if (claim.value !== null && !valueInText(claim.value, claim.unit, onSlide)) {
      return { status: 'rejected', reason: 'value_not_in_quote', page: n, start: loc.start, end: loc.end, score: loc.score };
    }
    return { status: loc.status, page: n, start: loc.start, end: loc.end, score: loc.score };
  }

  // Not in the text layer. Numbers read from a chart or scan can only be checked against the model's own quote.
  const page = pages[claim.page - 1];
  const visualAllowed = claim.from === 'image' || page?.imageOnly === true;
  if (page && visualAllowed) {
    if (claim.value !== null && !valueInText(claim.value, claim.unit, claim.quote)) {
      return { status: 'rejected', reason: 'value_not_in_quote', page: claim.page };
    }
    return { status: 'visual', page: claim.page };
  }
  return { status: 'rejected', reason: 'quote_not_on_page', page: claim.page };
}
