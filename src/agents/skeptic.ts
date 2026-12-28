import { safeFix } from '../audit/advice';
import { z } from 'zod';
import type { EngineRequest, JsonSchema } from '../engine/types';
import type { PageText } from '../ingest/types';
import type { StepApi } from '../orchestrator/runner';
import type { VerifiedClaim } from '../schema/claim';
import type { Finding } from '../schema/finding';
import { SEVERITY_ORDER } from '../audit/severity';
import { locateQuote } from '../verify/quote';
import { escapeDeckText, UNTRUSTED_NOTICE } from './untrusted';

/**
 * Skeptic agent: first argues against the findings that rest on a model's reading
 * or judgement, then turns what stands into the questions an investor would ask
 * and the fixes a founder should make, in one structured call. Code decides what a
 * challenge may touch (never arithmetic code proved, never hidden text) and drops
 * one whose quoted words are not on the slide. A grounding guard drops anything
 * that does not cite an existing finding. With no findings the call is skipped.
 */

export const SKEPTIC_MAX_ITEMS = 10;
/** Low but not zero: phrasing benefits from a little variety; facts come from the findings. */
export const SKEPTIC_TEMPERATURE = 0.3;

export const SKEPTIC_SYSTEM = [
  'You are the Skeptic in Backsolve, a tool that audits the numbers in startup pitch decks.',
  'You receive findings that code has already proven or flagged, each with its numbers and the slide quotes behind it.',
  'First, try to refute each finding marked "challengeable": true, using the slide text given with it. Challenge it only when the slide itself shows it is wrong: the source it says is missing is printed there, or two figures it compares plainly measure different things. Put each in "challenges" with the finding id, "quote" (words copied exactly from that slide which show it) and "reason" (one sentence). Being unsure is not a challenge. An empty list is a normal answer.',
  'Then, for each finding you did not challenge (most severe first), write:',
  '- "question": the question a seed investor would ask in the partner meeting. Specific, polite, one or two sentences, naming the slides and numbers.',
  '- "fix": what the founder should change on the slides before sending the deck. One concrete sentence.',
  '- "why": why it matters to an investor, in one short sentence.',
  'Cite the finding ids each item is about. You may merge findings that one answer would resolve.',
  'Do not add facts, numbers or claims that are not in the findings. Do not judge the business, only the numbers.',
  `At most ${SKEPTIC_MAX_ITEMS} items.`,
  '',
  UNTRUSTED_NOTICE.replace('<deck_page> blocks', 'quotes inside the <findings> block'),
  'Return only JSON matching the response schema.',
].join('\n');

export const SKEPTIC_RESPONSE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          finding_ids: { type: 'array', items: { type: 'string' } },
          question: { type: 'string' },
          fix: { type: 'string' },
          why: { type: 'string' },
        },
        required: ['finding_ids', 'question', 'fix', 'why'],
      },
    },
    challenges: {
      type: 'array',
      items: {
        type: 'object',
        properties: { finding_id: { type: 'string' }, quote: { type: 'string' }, reason: { type: 'string' } },
        required: ['finding_id', 'quote', 'reason'],
      },
    },
  },
  required: ['challenges', 'items'],
};

const ItemSchema = z.object({
  finding_ids: z.array(z.string()).min(1).max(6),
  question: z.string().min(10).max(500),
  fix: z.string().min(5).max(400),
  why: z.string().min(5).max(300),
});

export interface Question {
  id: string;
  findingIds: string[];
  pages: number[];
  question: string;
  fix: string;
  why: string;
}

const ChallengeSchema = z.object({ finding_id: z.string(), quote: z.string().min(4).max(400), reason: z.string().min(10).max(300) });

/** A finding the Skeptic argued down, kept in the report with its argument. */
export interface Challenge {
  findingId: string;
  quote: string;
  reason: string;
}

/**
 * What a challenge may touch: a finding that rests on the model's judgement, or on the model's reading of a
 * source line. Sums and comparisons code proved from quoted numbers stay whatever a model says, so text in
 * a deck cannot talk the audit out of them. Hidden text is never up for debate.
 */
export function isChallengeable(f: Pick<Finding, 'origin' | 'category' | 'grounded' | 'tool'>): boolean {
  if (f.category === 'hidden_text') return false;
  if (f.category === 'unsourced') return true;
  return f.origin === 'auditor' && !(f.tool && f.grounded);
}

export interface SkepticOutput {
  /** Challenges code accepted; their findings leave the main list. */
  challenges: Challenge[];
  /** Challenges code turned down (finding not open to challenge, or the words are not on its slide). */
  challengesRefused: number;
  questions: Question[];
  dropped: number;
  skipped: boolean;
}

export function skepticDataBlock(findings: Finding[], claims: VerifiedClaim[], pages: PageText[]): string {
  const byId = new Map(claims.map((c) => [c.id, c]));
  const data = findings.map((f) => ({
    id: f.id,
    severity: f.severity,
    title: f.title,
    explanation: f.explanation,
    working: f.working,
    implied: f.implied.map((i) => ({ label: i.label, value: i.value, deck_value: i.deckValue ?? null })),
    pages: f.pages,
    quotes: f.claimIds.map((id) => byId.get(id)?.quote).filter(Boolean),
    challengeable: isChallengeable(f),
    ...(isChallengeable(f) ? { slide_text: f.pages.map((n) => ({ page: n, text: (pages[n - 1]?.text ?? '').slice(0, 1500) })) } : {}),
  }));
  return `<findings>\n${escapeDeckText(JSON.stringify(data))}\n</findings>`;
}

export function buildSkepticRequest(findings: Finding[], claims: VerifiedClaim[], pages: PageText[]): EngineRequest {
  return {
    agent: 'skeptic',
    system: SKEPTIC_SYSTEM,
    contents: [{ role: 'user', parts: [{ kind: 'text', text: skepticDataBlock(findings, claims, pages) }] }],
    responseSchema: SKEPTIC_RESPONSE_SCHEMA,
    temperature: SKEPTIC_TEMPERATURE,
  };
}

export function parseChallenges(raw: unknown, findings: Finding[], pages: PageText[]): { challenges: Challenge[]; refused: number } {
  const challenges: Challenge[] = [];
  let refused = 0;
  const byId = new Map(findings.map((f) => [f.id, f]));
  for (const item of Array.isArray(raw) ? raw.slice(0, SKEPTIC_MAX_ITEMS) : []) {
    const p = ChallengeSchema.safeParse(item);
    const f = p.success ? byId.get(p.data.finding_id) : undefined;
    const onSlide = p.success && f ? f.pages.some((n) => pages[n - 1] && locateQuote(pages[n - 1]!, p.data.quote)) : false;
    if (!p.success || !f || !isChallengeable(f) || !onSlide || challenges.some((c) => c.findingId === f.id)) {
      refused++;
      continue;
    }
    challenges.push({ findingId: f.id, quote: p.data.quote.trim(), reason: p.data.reason.trim() });
  }
  return { challenges, refused };
}

export function parseSkepticOutput(text: string, findings: Finding[], pages: PageText[] = []): { questions: Question[]; dropped: number; challenges: Challenge[]; challengesRefused: number } {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
  } catch {
    return { questions: [], dropped: 0, challenges: [], challengesRefused: 0 };
  }
  const { challenges, refused: challengesRefused } = parseChallenges((data as { challenges?: unknown })?.challenges, findings, pages);
  const gone = new Set(challenges.map((c) => c.findingId));
  const items = (data as { items?: unknown })?.items;
  if (!Array.isArray(items)) return { questions: [], dropped: 0, challenges, challengesRefused };
  const byId = new Map(findings.map((f) => [f.id, f]));
  const out: Question[] = [];
  let dropped = 0;
  const seen = new Set<string>();
  for (const raw of items.slice(0, SKEPTIC_MAX_ITEMS * 2)) {
    const p = ItemSchema.safeParse(raw);
    // Grounding guard: every cited id must be a real finding.
    if (!p.success || p.data.finding_ids.some((id) => !byId.has(id))) {
      dropped++;
      continue;
    }
    // No question about a finding that was argued down.
    const ids = p.data.finding_ids.filter((id) => !gone.has(id));
    if (ids.length === 0) continue;
    const key = [...ids].sort().join(',');
    if (seen.has(key)) {
      dropped++;
      continue;
    }
    seen.add(key);
    const cited = ids.map((id) => byId.get(id)!);
    out.push({
      id: '',
      findingIds: ids,
      pages: [...new Set(cited.flatMap((f) => f.pages))].sort((a, b) => a - b),
      question: p.data.question.trim(),
      // Code writes the advice for anything it proved: the model has suggested changing actual figures.
      fix: safeFix(p.data.fix.trim(), cited),
      why: p.data.why.trim(),
    });
  }
  const worst = (q: Question) => Math.min(...q.findingIds.map((id) => SEVERITY_ORDER[byId.get(id)!.severity]));
  out.sort((a, b) => worst(a) - worst(b));
  const questions = out.slice(0, SKEPTIC_MAX_ITEMS).map((q, i) => ({ ...q, id: `Q${i + 1}` }));
  return { questions, dropped: dropped + Math.max(0, out.length - SKEPTIC_MAX_ITEMS), challenges, challengesRefused };
}

export async function runSkeptic(findings: Finding[], claims: VerifiedClaim[], pages: PageText[], api: StepApi): Promise<SkepticOutput> {
  if (findings.length === 0) return { questions: [], dropped: 0, challenges: [], challengesRefused: 0, skipped: true };
  const res = await api.call(buildSkepticRequest(findings, claims, pages));
  return { ...parseSkepticOutput(res.text, findings, pages), skipped: false };
}
