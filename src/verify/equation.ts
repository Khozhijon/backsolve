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
