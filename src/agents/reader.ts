import type { EngineRequest, JsonSchema, Part, Turn } from '../engine/types';
import { EngineError, toEngineError } from '../engine/types';
import type { Deck } from '../ingest/types';
import type { StepApi } from '../orchestrator/runner';
import { CLAIM_KINDS, ClaimSchema, UNITS, type Claim } from '../schema/claim';
import { normalize } from '../verify/normalize-text';
import { isMetricSpan, spotNumbers } from '../verify/spotter';
import { deckPageBlock, UNTRUSTED_NOTICE } from './untrusted';

/**
 * Reader agent: slide text (+ page image for image-only pages) → claims.
 * Structured output only. The model copies quotes and numbers; it never
 * computes. Everything it returns is checked by code afterwards
 * (schema here, quote and value grounding in verify/quote.ts).
 */

/** Pages per Reader call: a 12-page deck needs 3 calls (architecture §2 call budget). */
export const READER_PAGES_PER_CALL = 4;
/** Above this share of invalid items in a batch, ask the model once to repair its output. */
export const REPAIR_IF_INVALID_SHARE = 0.5;
export const READER_TEMPERATURE = 0;

export const READER_METRIC_KEYS = [
  'arr', 'mrr', 'revenue', 'revenue_monthly', 'gmv', 'gross_margin', 'churn_monthly', 'churn_annual',
  'arpu_monthly', 'cac', 'ltv', 'ltv_cac', 'payback_months', 'burn_monthly', 'cash', 'runway_months',
  'raise_amount', 'use_of_funds_share', 'valuation', 'tam', 'sam', 'som', 'customer_count', 'users',
  'paying_users', 'conversion', 'price_monthly', 'price_annual', 'growth_mom', 'growth_qoq', 'growth_yoy',
  'forecast_revenue', 'headcount',
] as const;

export const READER_SYSTEM = [
  'You are the Reader in Backsolve, a tool that audits the numbers in startup pitch decks.',
  'Your only job is to list the numeric claims on the slides you are given, exactly as written. Other steps check them; you never judge, compute or correct.',
  '',
  'Rules:',
  '1. One claim per number that describes the company, its customers, market, finances, plan or fundraise. Skip page numbers, footnote markers, phone numbers, calendar dates used only as labels, and digits inside names (e.g. "B2B", "Series A").',
  '2. "quote": copy the shortest run of slide text that contains the number and what it measures (usually 3 to 20 words), character for character. Do not fix typos, reorder, or join text from two places.',
  '3. "value": the number as written, in base units: "$1.2M" → 1200000, "$96K" → 96000, "4%" → 4, "9.1x" → 9.1, "18 months" → 18. For a range ("$10–20M") give the first end. Never derive one metric from another: "$96K MRR" is value 96000 with metric "mrr", never an ARR.',
  `4. "metric": a snake_case key. Use one of these when it fits: ${READER_METRIC_KEYS.join(', ')}. Otherwise write a short descriptive key.`,
  '4b. The metric keys above are for the company\'s own current figures. A target or plan ("goal: 3,000 restaurants live"), a forecast, an industry or market benchmark ("median restaurant pre-tax margin 4.8%"), or a competitor\'s figure gets its own key with a prefix: target_, forecast_, industry_ or competitor_ (for example target_customer_count, industry_margin). Never give such a number the company\'s own key.',
  '5. "unit": usd, eur or gbp for money; percent; multiple; count; months; years; none.',
  '6. "period": the period or date the number refers to, as written on the slide ("Q3 2026", "FY25", "by 2030", "per month"); null if none is given.',
  '7. "source": the source the slide cites for this number (e.g. "Gartner 2025"); null if the slide cites none. Never invent a source.',
  '8. "from": "text" when the number is in the slide text; "image" only when you read it from the page image (a chart or scan with no text label).',
  '9. "statement": one plain sentence restating the claim with its number.',
  `10. "kind": one of ${CLAIM_KINDS.join(', ')}.`,
  '11. A parser lists the numbers it found under each slide. Check every one of them; include each that is a claim under rule 1.',
  '12. A chart or table series (one measure at several dates, e.g. MRR by quarter) gives one claim per point: each with the same metric key and that point\'s own date in "period".',
  '',
  UNTRUSTED_NOTICE,
  'Return only JSON matching the response schema.',
].join('\n');

export const READER_RESPONSE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    claims: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          page: { type: 'integer' },
          quote: { type: 'string' },
          statement: { type: 'string' },
          kind: { type: 'string', enum: [...CLAIM_KINDS] },
          metric: { type: 'string' },
          value: { type: 'number', nullable: true },
          unit: { type: 'string', enum: [...UNITS] },
          period: { type: 'string', nullable: true },
          source: { type: 'string', nullable: true },
          from: { type: 'string', enum: ['text', 'image'] },
        },
        required: ['page', 'quote', 'statement', 'kind', 'metric', 'value', 'unit', 'period', 'source', 'from'],
      },
    },
  },
  required: ['claims'],
};

export interface ReaderInput {
  deck: Deck;
  /** JPEG (base64) per page number, for image-only pages. Rendered in the browser. */
  images?: Map<number, string>;
  pagesPerCall?: number;
}

export interface ReaderBatchReport {
  pages: number[];
  claims: number;
  invalid: string[];
  repaired: boolean;
  failed?: string;
}

export interface ReaderOutput {
  claims: Claim[];
  unreadPages: number[];
  batches: ReaderBatchReport[];
}

export function batchPages(pageCount: number, size = READER_PAGES_PER_CALL): number[][] {
  const out: number[][] = [];
  for (let p = 1; p <= pageCount; p += size) out.push(Array.from({ length: Math.min(size, pageCount - p + 1) }, (_, k) => p + k));
  return out;
}

export function buildReaderRequest(input: ReaderInput, pages: number[]): EngineRequest {
  const parts: Part[] = [{ kind: 'text', text: `Slides ${pages[0]}–${pages.at(-1)} of a ${input.deck.pageCount}-slide deck.` }];
  for (const n of pages) {
    const page = input.deck.pages[n - 1]!;
    const spotted = spotNumbers(n, page.text).filter(isMetricSpan).map((s) => s.raw);
    const hint = spotted.length ? `Numbers found by the parser on slide ${n}: ${spotted.join(' · ')}` : `The parser found no numbers in the text of slide ${n}.`;
    const imageOnly = page.imageOnly && input.images?.has(n);
    parts.push({ kind: 'text', text: deckPageBlock(n, page.text, imageOnly ? `${hint}\nSlide ${n} is mostly an image; its picture follows. Use "from": "image" for numbers read from it.` : hint) });
    if (imageOnly) parts.push({ kind: 'image', mimeType: 'image/jpeg', base64: input.images!.get(n)! });
  }
  return {
    agent: 'reader',
    system: READER_SYSTEM,
    contents: [{ role: 'user', parts }],
    responseSchema: READER_RESPONSE_SCHEMA,
    temperature: READER_TEMPERATURE,
  };
}

export interface ParsedBatch {
  claims: Claim[];
  errors: string[];
  fatal: boolean;
}

export function parseReaderOutput(text: string, pages: number[]): ParsedBatch {
  let data: unknown;
  try {
    data = JSON.parse(stripFence(text));
  } catch {
    return { claims: [], errors: ['The answer was not valid JSON.'], fatal: true };
  }
  const items = (data as { claims?: unknown })?.claims;
  if (!Array.isArray(items)) return { claims: [], errors: ['The answer has no "claims" array.'], fatal: true };

  const claims: Claim[] = [];
  const errors: string[] = [];
  const counters = new Map<number, number>();
  items.forEach((raw, i) => {
    const page = (raw as { page?: unknown })?.page;
    const k = typeof page === 'number' ? (counters.get(page) ?? 0) + 1 : 0;
    const parsed = ClaimSchema.safeParse({ ...(raw as object), id: `p${String(page)}-c${k}` });
    if (!parsed.success) {
      errors.push(`claims[${i}]: ${parsed.error.issues.map((x) => `${x.path.join('.') || 'item'} ${x.message}`).join('; ')}`);
      return;
    }
    if (!pages.includes(parsed.data.page)) {
      errors.push(`claims[${i}]: page ${parsed.data.page} is not one of the slides given (${pages.join(', ')}).`);
      return;
    }
    counters.set(parsed.data.page, k);
    claims.push(parsed.data);
  });
  return { claims, errors, fatal: false };
}

function stripFence(text: string): string {
  const m = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(text);
  return m ? m[1]! : text;
}

function needsRepair(p: ParsedBatch): boolean {
  if (p.fatal) return true;
  const total = p.claims.length + p.errors.length;
  return total > 0 && p.errors.length / total > REPAIR_IF_INVALID_SHARE;
}

async function readBatch(input: ReaderInput, pages: number[], api: StepApi): Promise<{ claims: Claim[]; report: ReaderBatchReport }> {
  const req = buildReaderRequest(input, pages);
  const first = await api.call(req);
  let parsed = parseReaderOutput(first.text, pages);
  let repaired = false;
  if (needsRepair(parsed)) {
    repaired = true;
    const repairTurns: Turn[] = [
      ...req.contents,
      { role: 'model', parts: [{ kind: 'text', text: first.text.slice(0, 20_000) }] },
      {
        role: 'user',
        parts: [{ kind: 'text', text: `Your answer failed validation:\n- ${parsed.errors.slice(0, 15).join('\n- ')}\nReturn the complete corrected JSON for these slides only.` }],
      },
    ];
    const second = await api.call({ ...req, contents: repairTurns });
    const reparsed = parseReaderOutput(second.text, pages);
    if (!reparsed.fatal && reparsed.claims.length >= parsed.claims.length) parsed = reparsed;
  }
  if (parsed.fatal) throw new EngineError('bad_request', `Reader output for slides ${pages.join(', ')} was unusable after one repair: ${parsed.errors.join(' ')}`);
  return { claims: parsed.claims, report: { pages, claims: parsed.claims.length, invalid: parsed.errors, repaired } };
}

/** Removes exact repeats (same page, quote and value) that overlapping prompts can produce. */
export function dedupeClaims(claims: Claim[]): Claim[] {
  const seen = new Set<string>();
  return claims.filter((c) => {
    const key = `${c.page}|${normalize(c.quote)}|${c.value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function runReader(input: ReaderInput, api: StepApi): Promise<ReaderOutput> {
  const batches = batchPages(input.deck.pageCount, input.pagesPerCall);
  const settled = await Promise.allSettled(batches.map((pages) => readBatch(input, pages, api)));
  const claims: Claim[] = [];
  const reports: ReaderBatchReport[] = [];
  const unreadPages: number[] = [];
  let lastError: EngineError | undefined;
  settled.forEach((s, i) => {
    const pages = batches[i]!;
    if (s.status === 'fulfilled') {
      claims.push(...s.value.claims);
      reports.push(s.value.report);
      api.partial({ kind: 'reader_batch', pages, claims: s.value.claims.length });
    } else {
      const err = toEngineError(s.reason);
      if (err.kind === 'aborted') throw err;
      lastError = err;
      unreadPages.push(...pages);
      reports.push({ pages, claims: 0, invalid: [], repaired: false, failed: err.message });
    }
  });
  // A partly read deck is still useful; a fully unread one is a failed step.
  if (unreadPages.length === input.deck.pageCount && lastError) throw lastError;
  return { claims: dedupeClaims(claims), unreadPages, batches: reports };
}
