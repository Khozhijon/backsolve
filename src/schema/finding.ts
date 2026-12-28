import { z } from 'zod';
import type { Implied, Needed, ToolName, Verdict } from '../tools/calculators';

/** Data contract for a finding (architecture §3, amended by the four-lens review). */

export const FINDING_CATEGORIES = [
  'cross_slide_conflict',
  'arithmetic',
  'unit_economics',
  'runway',
  'market_funnel',
  'bottom_up_market',
  'growth',
  'share_sum',
  'projection_aggressive',
  'unsourced',
  'hidden_text',
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

export type Severity = 'high' | 'medium' | 'low';

/** Who produced the finding. Only code-proven findings may be HIGH. */
export type FindingOrigin = 'rules' | 'consistency' | 'auditor' | 'hidden_text';

export interface Finding {
  id: string;
  category: FindingCategory;
  severity: Severity;
  origin: FindingOrigin;
  verdict: Verdict | 'flag';
  title: string;
  /** What the problem is about (a metric, the words of a sum), so two of one kind are not taken for one. */
  subject?: string;
  explanation: string;
  claimIds: string[];
  pages: number[];
  tool?: ToolName;
  working: string[];
  implied: Implied[];
  /** What one input would have to be for the stated figure to hold. Only on serious, grounded findings. */
  needed?: Needed[];
  /** True when every tool input was taken from a verified claim with the same value. */
  grounded: boolean;
}

/** What the Auditor submits through `submit_findings` (before code assigns severity). */
export const SubmittedFindingSchema = z.object({
  category: z.enum(FINDING_CATEGORIES),
  title: z.string().min(1).max(140),
  explanation: z.string().min(1).max(600),
  claim_ids: z.array(z.string()).min(1).max(8),
  /** Index into the tool results of this run that back the finding, or null for a judgement call. */
  tool_call_id: z.number().int().min(0).nullable(),
  verdict: z.enum(['inconsistent', 'aggressive', 'unverifiable', 'flag']),
});
export type SubmittedFinding = z.infer<typeof SubmittedFindingSchema>;
