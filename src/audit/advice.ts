import type { Finding, FindingCategory } from '../schema/finding';

/**
 * What to do about a finding, in words code can stand behind. A model's advice can be to change a measured
 * figure until the sum works ("update the MRR to $175K"), which is advice to misstate the business. So for
 * anything code proved, code writes the advice; a model's advice survives only for a judgement call, and only
 * when it names no new figure and does not ask to change a measured one.
 */

const FIX: Record<FindingCategory, string> = {
  cross_slide_conflict: 'Confirm which figure is the measured one and correct the other slide; never change an actual to match a claim.',
  arithmetic: 'Recompute the total from the figures in the sum; change an input only if your source shows a different one.',
  unit_economics: 'Keep the measured inputs (price, churn, margin, acquisition cost) and recalculate LTV, LTV:CAC and payback from them.',
  runway: 'Keep cash and burn as measured and state the runway they give; if the months count a new raise, say so on the slide.',
  market_funnel: 'Check each market size against its source and definition, and show how the SOM would be reached within the SAM.',
  bottom_up_market: 'Recompute the market size from the count and price on the slide; change the count or price only if your source shows a different one.',
  growth: 'State the growth rate your own measured series gives, with the period it covers.',
  share_sum: 'Restate the planned split so the shares total 100% and the amounts total the raise.',
  projection_aggressive: 'Show the drivers behind the steepest year, or use a forecast you can explain.',
  unsourced: 'Add the source and year under the figure, or remove it.',
  hidden_text: 'Remove the text from the file before sending it.',
};

/** Unit economics and the two revenue checks have their own wording: ARR and MRR are both measured. */
const REVENUE_FIX = 'Confirm which of ARR and monthly revenue is measured, and for which month, then restate the other from it; never change an actual to match a claim.';

const proven = (f: Finding) => f.origin === 'rules' || f.origin === 'consistency' || f.origin === 'hidden_text' || f.grounded;

/** The advice code writes for a proven finding, or null for a judgement call. */
export function codeFix(f: Finding): string | null {
  if (!proven(f)) return null;
  return f.tool === 'revenue_math' ? REVENUE_FIX : FIX[f.category];
}

/** A figure other than a slide number or "100%". */
const NEW_FIGURE = /\d/;
const CHANGES_ACTUAL = /\b(?:change|update|adjust|set|increase|decrease|raise|lower|reduce|restate|revise|correct)\b[^.]{0,60}\b(?:churn|arr|mrr|revenue|customers?|users?|margin|cac|cash|burn|price|retention|growth)\b/i;

/** The advice to show for one question: code's for proven findings, otherwise the model's if it is safe. */
export function safeFix(model: string, findings: Finding[]): string {
  const written = [...new Set(findings.map(codeFix).filter((x): x is string => x !== null))];
  if (written.length) return written.join(' ');
  const rest = model.replace(/\bslides? \d+(?:\s*(?:,|and|&)\s*\d+)*|\b100%/gi, '');
  if (NEW_FIGURE.test(rest) || CHANGES_ACTUAL.test(model)) return [...new Set(findings.map((f) => FIX[f.category]))].join(' ');
  return model;
}
