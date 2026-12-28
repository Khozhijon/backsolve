import type { PageText } from '../ingest/types';
import type { Claim } from '../schema/claim';
import { valuesClose } from './quote';
import { spotNumbers, type NumberSpan } from './spotter';

/**
 * A table headed "$ in thousands" writes 4,120 and means 4,120,000. Code reads that header for the money
 * cells under it. A bare amount on such a slide that code cannot place in the table has no known size,
 * so it takes part in no calculation.
 */

const FACTOR: Record<string, number> = { thousands: 1e3, millions: 1e6, billions: 1e9, k: 1e3, m: 1e6, mm: 1e6, mn: 1e6, bn: 1e9 };
const LONG = "thousands|millions|billions|['’]?000['’]?s?";
const CURRENCY = '(?:us\\$|[$€£]|\\b(?:usd|eur|gbp)\\b)';

interface Header {
  line: number;
  factor: number;
  money: boolean;
}

const HEADERS: { re: RegExp; money?: boolean }[] = [
  // "$ in thousands", "£'000"
  { re: new RegExp(`${CURRENCY}\\s*(?:in\\s*)?(${LONG})(?![a-z0-9])`), money: true },
  // "($mm, except where noted)", "($M)", "($ in mm)"
  { re: new RegExp(`\\(\\s*${CURRENCY}\\s*(?:in\\s*)?(mm|mn|bn|m|k)(?![a-z0-9&])[^)]*\\)`), money: true },
  // "(in millions)", "(000s)"
  { re: new RegExp(`\\(\\s*(?:(?:all )?(?:figures|amounts|values) )?(?:in\\s*)?(${LONG})(?![a-z0-9])[^)]*\\)`) },
  { re: new RegExp(`\\b(?:figures|amounts|values|financials) (?:are )?(?:(?:shown|presented|expressed|stated) )?in (thousands|millions|billions)\\b`) },
  // A line that says only "In thousands".
  { re: /^\s*in (thousands|millions|billions)(?: of (?:us )?(?:dollars|euros|pounds))?(?:,? except [^.]*)?\s*[.:]?\s*$/ },
];

const COUNTED = /\b(?:subscribers?|users?|customers?|members?|units?|nights?|downloads?|people|employees|headcount|count|volume)\b/;

/** "( $ i n m m )" is one header set with spaced letters. */
const unspaced = (line: string) =>
  line.replace(/\(([^()]*)\)/g, (all, inner: string) => {
    const parts = inner.trim().split(/\s+/);
    return parts.length > 3 && parts.filter((p) => p.length === 1).length > parts.length * 0.7 ? `(${parts.join('')})` : all;
  });

function headerOf(text: string, line: number): Header | undefined {
  const l = unspaced(text).toLowerCase();
  for (const { re, money } of HEADERS) {
    const unit = re.exec(l)?.[1];
    if (unit === undefined) continue;
    // "Subscribers (in thousands)" scales a count, not the money around it.
    if (!money && COUNTED.test(l)) return undefined;
    return { line, factor: FACTOR[unit] ?? 1e3, money: money === true };
  }
  return undefined;
}

/** A row or figure of one unit each, which a table's thousands or millions do not apply to. */
const PER_UNIT = /\bper\b|\/\s?(?:mo|month|user|unit|seat|year|yr)\b|\b(?:average|avg|price|pricing|arpu|arpa|aov|acv|aav|cac|ltv|fees?|rate|ticket|each|salary|rent)\b/i;
const unitWords = (s: string) => s.replace(/\([^()]*\)/g, ' ').replace(/run[\s-]?rate/gi, ' ').replace(/_/g, ' ');

/** True when the figure carries its own scale ("$366mm", or the "$10" of "$10–20M"). */
const ownScale = (s: NumberSpan) => Math.abs(s.value) !== Number(/\d[\d,]*(?:\.\d+)?/.exec(s.raw)![0].replace(/,/g, ''));

/**
 * The factor for a money claim found at `start`–`end` of the page: a number when a table header governs it,
 * null when the slide has such a header but code cannot tell whether it does, undefined when nothing scales it.
 */
export function tableScale(page: PageText, start: number, end: number, claim: Pick<Claim, 'value' | 'unit' | 'quote' | 'metric'>): number | null | undefined {
  const { value, unit } = claim;
  if (value === null || (unit !== 'usd' && unit !== 'eur' && unit !== 'gbp')) return undefined;
  const lines = page.text.split('\n');
  let headers = lines.flatMap((text, i) => headerOf(text, i) ?? []);
  if (headers.some((h) => h.money)) headers = headers.filter((h) => h.money);
  if (!headers.length) return undefined;
  const span = spotNumbers(page.page, page.text).find((s) => s.start >= start && s.end <= end && valuesClose(Math.abs(s.value), Math.abs(value)));
  if (!span) return null;
  if (ownScale(span)) return undefined;
  const at = page.text.slice(0, span.start).split('\n').length - 1;
  const row = lines[at]!;
  if (PER_UNIT.test(unitWords(`${row} ${claim.quote} ${claim.metric}`))) return null;
  const sameLine = headers.find((h) => h.line === at);
  if (sameLine) return sameLine.factor;
  const cells = spotNumbers(page.page, row).filter((s) => (s.kind === 'count' || s.kind === 'currency') && !ownScale(s));
  // A table row is a label and then cells; words between the figures make it a sentence.
  const afterFirst = row.replace(/\([^()\d]*\)/g, ' ').replace(/^\D*/, '').replace(/\bn\/?[am]\b/gi, ' ');
  if (/[a-z]{2,}/i.test(afterFirst)) return null;
  const above = headers.filter((h) => h.line < at).at(-1);
  return above && cells.length >= 2 ? above.factor : null;
}
