import { spotNumbers, type NumberSpan } from './spotter';

/**
 * Reads a multiplication a slide writes out for a market size, "214,000 restaurants × $2,220 = $575M",
 * from the slide's own text (or a verified quote of it), so no number in it comes from the model.
 */
export interface WrittenProduct {
  /** Possible customer counts on the non-price side, largest first. */
  counts: number[];
  price: number;
  claimed: number;
  /** The wording prices by the month, so a yearly total (× 12) is also a fair reading. */
  monthly: boolean;
}

const TIMES = /×|\s[xX*]\s/g;
/** How many lines a written equation may wrap over, on each side of its "×". */
const WRAP = 2;
const isPlain = (s: NumberSpan) => s.kind === 'count';

export function parseWrittenProduct(quote: string): WrittenProduct | null {
  // Asides in brackets ("5% of metro independents") explain an operand; they are not operands.
  const text = quote.replace(/\s+/g, ' ').replace(/\([^()]*\)/g, ' ');
  const times = [...text.matchAll(TIMES)];
  if (times.length !== 1) return null;
  const at = times[0]!.index;
  const equals = text.indexOf('=', at);
  if (equals < 0 || text.indexOf('=', equals + 1) >= 0 || text.slice(0, at).includes('=')) return null;
  const sides = [text.slice(0, at), text.slice(at + times[0]![0].length, equals)].map((s) => spotNumbers(0, s));
  const claimed = spotNumbers(0, text.slice(equals + 1)).find((s) => s.kind === 'currency')?.value;
  if (claimed === undefined) return null;
  // A share or a multiple as an operand ("40% of 214,000", "revenue × 3x") is not count × price: leave it to the Auditor.
  if (sides.some((side) => side.some((s) => s.kind === 'percent' || s.kind === 'multiple'))) return null;
  // Exactly one side carries the price: money and no count. The other carries the count; a headline figure there is ignored.
  const priceSide = sides.findIndex((side) => side.filter((s) => s.kind === 'currency').length === 1 && !side.some(isPlain));
  if (priceSide < 0) return null;
  const price = sides[priceSide]!.find((s) => s.kind === 'currency')!.value;
  const counts = sides[1 - priceSide]!.filter(isPlain).map((s) => s.value).sort((a, b) => b - a);
  if (counts.length === 0) return null;
  return { counts, price, claimed, monthly: /\/\s?mo\b|month/i.test(text) };
}

/**
 * The stretches of a slide's text that look like one written equation, one per "×": a few lines before it
 * (after any earlier "="), and what follows up to the first money figure after the next "=".
 * The Reader often quotes only fragments of such a line, so this does not depend on its quotes.
 */
export function writtenEquationsOnPage(pageText: string): string[] {
  const lines = pageText.split('\n');
  const found: string[] = [];
  for (const [i, line] of lines.entries()) {
    for (const times of line.matchAll(TIMES)) {
      const earlier = [...lines.slice(Math.max(0, i - WRAP), i), line.slice(0, times.index)].join('\n');
      const before = earlier.slice(earlier.lastIndexOf('=') + 1);
      const later = [line.slice(times.index + times[0].length), ...lines.slice(i + 1, i + 1 + WRAP)].join('\n');
      const equals = later.indexOf('=');
      if (equals < 0) continue;
      const result = spotNumbers(0, later.slice(equals + 1)).find((s) => s.kind === 'currency');
      if (!result) continue;
      found.push(`${before} × ${later.slice(0, equals + 1 + result.end)}`);
    }
  }
  return found;
}

/** A written chain with a share or three or more factors: "3,200 farms × 18% × $4,900 = $4.1M". */
export interface WrittenChain {
  /** `noun` marks a count of things ("12 metros"), as opposed to a bare 12 or "12 months". */
  factors: Array<{ value: number; kind: 'currency' | 'percent' | 'count'; noun?: boolean }>;
  claimed: number;
  monthly: boolean;
  /** The words of the sum without its figures, which name it when a deck has more than one. */
  words: string;
}

/**
 * Strict on purpose: every part between the "×" signs holds exactly one number, at most one of them is
 * money, none is a multiple, and the result is of the same kind. Anything less clear is left to the Auditor.
 */
export function parseWrittenChain(equation: string): WrittenChain | null {
  const text = equation.replace(/\([^()]*\)/g, ' ');
  const equals = text.indexOf('=');
  if (equals < 0 || text.indexOf('=', equals + 1) >= 0) return null;
  const parts = text.slice(0, equals).split(TIMES);
  // Lines above the first factor belong to something else: keep from the last line that holds a number.
  const lead = parts[0]!.split('\n');
  let last = lead.length - 1;
  while (last >= 0 && spotNumbers(0, lead[last]!).length === 0) last--;
  if (last < 0) return null;
  parts[0] = lead.slice(last).join('\n');
  const factors: WrittenChain['factors'] = [];
  for (const part of parts) {
    const spans = spotNumbers(0, part.replace(/\s+/g, ' '));
    const [only] = spans;
    if (spans.length !== 1 || !only || (only.kind !== 'currency' && only.kind !== 'percent' && only.kind !== 'count') || only.rangeWith !== undefined) return null;
    const after = part.replace(/\s+/g, ' ').split(only.raw)[1] ?? '';
    factors.push({ value: only.value, kind: only.kind, ...(only.value === 12 && /^\s*(?!months?\b|mos?\b)[a-z]{3,}/i.test(after) ? { noun: true } : {}) });
  }
  const money = factors.filter((f) => f.kind === 'currency').length;
  if (money > 1 || !(factors.length >= 3 || (factors.length === 2 && factors.some((f) => f.kind === 'percent')))) return null;
  const result = spotNumbers(0, text.slice(equals + 1))[0];
  if (!result || result.kind !== (money ? 'currency' : 'count')) return null;
  const words = (parts.join(' ').toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !/^(?:months?|years?)$/.test(w)).slice(0, 6).join(' ');
  return { factors, claimed: result.value, monthly: /\/\s?mo\b|month/i.test(text), words };
}

/** Every chain a slide writes out, once per result: the reading with the most factors. */
export function writtenChainsOnPage(pageText: string): WrittenChain[] {
  const byResult = new Map<number, WrittenChain>();
  for (const equation of writtenEquationsOnPage(pageText)) {
    const chain = parseWrittenChain(equation);
    if (chain && chain.factors.length > (byResult.get(chain.claimed)?.factors.length ?? 0)) byResult.set(chain.claimed, chain);
  }
  return [...byResult.values()];
}
