/**
 * Periods (code, no model): what a burn or a month count is stated in, read from the slide's words.
 * `null` means code cannot tell, and then the figure is not used.
 */
import type { TypedValue } from './normalise';
import { spotNumbers } from './spotter';
import { valuesClose } from './quote';
import type { VerifiedClaim } from '../schema/claim';

const SHORTER = /\b(?:per|a|each|every)\s+(?:week|day)\b|\b(?:weekly|daily)\b|\/\s?(?:wk|week|day)\b/i;
const MONTHLY = /\bmonthly\b|\bmonth\b|\/\s?mo\b/i;
const QUARTERLY = /\bquarterly\b|\b(?:per|a|each|every)\s+quarter\b|\/\s?(?:q|qtr|quarter)\b/i;
const YEARLY = /\bannual(?:ly|i[sz]ed)?\b|\byearly\b|\b(?:per|a|each|every)\s+year\b|\bper annum\b|\bp\.a\.|\/\s?(?:yr|year)\b/i;

/** How many months one stated burn covers: 1, 3 or 12. `line` is the slide line, read only if the quote says nothing. */
export function burnMonths(claim: Pick<VerifiedClaim, 'quote' | 'period'>, t: Pick<TypedValue, 'period'>, line = ''): 1 | 3 | 12 | null {
  // On a line with several figures, only the part that speaks of the burn.
  const nearby = line.split(/[|;·•]| {3,}/).find((part) => /burn|spend/i.test(part)) ?? '';
  for (const text of [`${claim.quote} ${claim.period ?? ''}`, nearby]) {
    if (SHORTER.test(text)) return null;
    if (MONTHLY.test(text)) return 1;
    if (QUARTERLY.test(text)) return 3;
    if (YEARLY.test(text)) return 12;
  }
  // "Burn of $300K in Q3 2026" may be the quarter's total or a month of it. "As of" names a day, not a span.
  const p = t.period;
  const spansTime = Boolean(p && (p.quarter || p.half || (p.year && !p.month)));
  return spansTime && !/\bas of\b/i.test(claim.quote) ? null : 1;
}

/** Months in one unit of a stated duration ("2 years" → 12, "3 quarters" → 3); null for weeks and days. */
export function monthsPerUnit(claim: Pick<VerifiedClaim, 'quote' | 'value'>, unit: TypedValue['unit']): number | null {
  if (unit === 'years') return 12;
  const spans = spotNumbers(0, claim.quote);
  let span = spans.find((s) => claim.value !== null && valuesClose(s.value, claim.value));
  if (!span) return 1; // the Reader converted it: not the number written
  if (span.rangeWith !== undefined) span = spans[Math.max(span.rangeWith, spans.indexOf(span))]!;
  const word = /^\+?\s*[-–—]?\s*(years?|yrs?|quarters?|qtrs?|weeks?|wks?|days?)\b/i.exec(claim.quote.slice(span.end))?.[1]?.toLowerCase();
  if (!word) return 1;
  if (word.startsWith('y')) return 12;
  return word.startsWith('q') ? 3 : null;
}

/** A per-month figure whose own words say it is per year: not to be used as monthly. */
export const saysYearlyOnly = (claim: Pick<VerifiedClaim, 'quote' | 'period'>): boolean => {
  const text = `${claim.quote} ${claim.period ?? ''}`;
  return YEARLY.test(text) && !MONTHLY.test(text);
};

/** The money sign figures are written with: "$" unless the quotes show euros or pounds and no dollar. */
export function moneySign(text: string, units: ReadonlyArray<string> = []): '$' | '€' | '£' {
  if (text.includes('$')) return '$';
  if (text.includes('€') || units.includes('eur')) return '€';
  return text.includes('£') || units.includes('gbp') ? '£' : '$';
}
