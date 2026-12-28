import { z } from 'zod';

/** Data contract for one numeric or factual claim read from a slide (architecture §3). */

export const CLAIM_KINDS = [
  'market_size',
  'growth',
  'revenue',
  'users',
  'pricing',
  'unit_economics',
  'funding',
  'burn_runway',
  'team',
  'traction',
  'other',
] as const;

export const UNITS = ['usd', 'eur', 'gbp', 'percent', 'multiple', 'count', 'months', 'years', 'none'] as const;

export const ClaimSchema = z.object({
  id: z.string().min(1),
  page: z.number().int().min(1),
  /** Verbatim text from the slide that contains the number. */
  quote: z.string().min(1).max(400),
  /** Plain restatement, e.g. "Annual recurring revenue is $1.2M as of Q3 2026". */
  statement: z.string().min(1).max(400),
  kind: z.enum(CLAIM_KINDS),
  /** Normalised metric key, e.g. arr, mrr, tam, sam, som, cac, ltv, churn_monthly, gross_margin. */
  metric: z.string().min(1).max(40),
  /** Value in base units as written: $1.2M → 1200000; 42% → 42. Null for non-numeric claims. */
  value: z.number().nullable(),
  unit: z.enum(UNITS),
  /** Period or date the value refers to, as written ("FY25", "Q3 2026", "monthly"), or null. */
  period: z.string().max(60).nullable(),
  /** Source cited on the slide ("Gartner 2025") or null when none is cited. */
  source: z.string().max(200).nullable(),
  /** Where the number was read: the text layer or the page image (charts, scans). */
  from: z.enum(['text', 'image']),
});

export type Claim = z.infer<typeof ClaimSchema>;

export type VerificationStatus = 'exact' | 'fuzzy' | 'visual' | 'rejected';

export type RejectReason = 'quote_not_on_page' | 'value_not_in_quote';

export interface Verification {
  status: VerificationStatus;
  reason?: RejectReason;
  /** Page where the quote was actually found (may differ from claim.page by one). */
  page: number;
  /** Character range in that page's text, when found in the text layer. */
  start?: number;
  end?: number;
  /** Token overlap for fuzzy matches (0–1). */
  score?: number;
  /** A table header over this money figure ("$ in thousands" → 1000); null when its size cannot be told. */
  scale?: number | null;
}

export type VerifiedClaim = Claim & { verification: Verification };
