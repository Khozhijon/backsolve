import type { FindingCategory, FindingOrigin, Severity } from '../schema/finding';
import type { Verdict } from '../tools/calculators';

/**
 * Severity rules (precision over recall). A judge or founder should be able
 * to trust every HIGH:
 * - HIGH only when code proved it: a deterministic conflict or recomputation,
 *   with every input traced to a verified claim (grounded), beyond the named
 *   threshold of the tool that found it.
 * - "Aggressive" assumptions (hockey sticks, big SOM shares) are MEDIUM: a
 *   judgement about plausibility, not an error.
 * - Model-judged findings (no tool, or tool inputs not all grounded) are at
 *   most MEDIUM.
 * - Unsourced market or traction figures are LOW.
 * - Hidden text keeps the detector's own severity.
 */
export function assignSeverity(args: {
  origin: FindingOrigin;
  category: FindingCategory;
  verdict: Verdict | 'flag';
  grounded: boolean;
  detectorSeverity?: Severity;
}): Severity {
  const { origin, category, verdict, grounded } = args;
  if (category === 'hidden_text') return args.detectorSeverity ?? 'medium';
  if (category === 'unsourced') return 'low';
  if (verdict === 'aggressive') return 'medium';
  if (verdict === 'unverifiable' || verdict === 'consistent') return 'low';
  const codeProven = origin === 'rules' || origin === 'consistency' || (origin === 'auditor' && grounded);
  if (verdict === 'inconsistent' && codeProven) return 'high';
  return 'medium';
}

export const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
