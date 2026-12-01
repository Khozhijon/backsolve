import { z } from 'zod';
import type { EngineRequest, JsonSchema } from '../engine/types';
import type { StepApi } from '../orchestrator/runner';
import type { VerifiedClaim } from '../schema/claim';
import type { Finding } from '../schema/finding';
import { SEVERITY_ORDER } from '../audit/severity';
import { escapeDeckText, UNTRUSTED_NOTICE } from './untrusted';

/**
 * Skeptic agent: turns findings into the questions an investor would ask and
 * the fixes a founder should make, in one structured call. A grounding guard
 * drops anything that does not cite an existing finding. With no findings the
 * call is skipped (the report shows the clean-deck card instead).
 */

export const SKEPTIC_MAX_ITEMS = 10;
/** Low but not zero: phrasing benefits from a little variety; facts come from the findings. */
export const SKEPTIC_TEMPERATURE = 0.3;

export const SKEPTIC_SYSTEM = [
  'You are the Skeptic in Backsolve, a tool that audits the numbers in startup pitch decks.',
  'You receive findings that code has already proven or flagged, each with its numbers and the slide quotes behind it.',
  'For each finding (most severe first), write:',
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
  },
  required: ['items'],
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

export interface SkepticOutput {
  questions: Question[];
  dropped: number;
  skipped: boolean;
}

export function skepticDataBlock(findings: Finding[], claims: VerifiedClaim[]): string {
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
  }));
  return `<findings>\n${escapeDeckText(JSON.stringify(data))}\n</findings>`;
}

export function buildSkepticRequest(findings: Finding[], claims: VerifiedClaim[]): EngineRequest {
  return {
    agent: 'skeptic',
    system: SKEPTIC_SYSTEM,
    contents: [{ role: 'user', parts: [{ kind: 'text', text: skepticDataBlock(findings, claims) }] }],
    responseSchema: SKEPTIC_RESPONSE_SCHEMA,
    temperature: SKEPTIC_TEMPERATURE,
  };
}

export function parseSkepticOutput(text: string, findings: Finding[]): { questions: Question[]; dropped: number } {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
  } catch {
    return { questions: [], dropped: 0 };
  }
  const items = (data as { items?: unknown })?.items;
  if (!Array.isArray(items)) return { questions: [], dropped: 0 };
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
    const key = [...p.data.finding_ids].sort().join(',');
    if (seen.has(key)) {
      dropped++;
      continue;
    }
    seen.add(key);
    const cited = p.data.finding_ids.map((id) => byId.get(id)!);
    out.push({
      id: '',
      findingIds: p.data.finding_ids,
      pages: [...new Set(cited.flatMap((f) => f.pages))].sort((a, b) => a - b),
      question: p.data.question.trim(),
      fix: p.data.fix.trim(),
      why: p.data.why.trim(),
    });
  }
  const worst = (q: Question) => Math.min(...q.findingIds.map((id) => SEVERITY_ORDER[byId.get(id)!.severity]));
  out.sort((a, b) => worst(a) - worst(b));
  const questions = out.slice(0, SKEPTIC_MAX_ITEMS).map((q, i) => ({ ...q, id: `Q${i + 1}` }));
  return { questions, dropped: dropped + Math.max(0, out.length - SKEPTIC_MAX_ITEMS) };
}

export async function runSkeptic(findings: Finding[], claims: VerifiedClaim[], api: StepApi): Promise<SkepticOutput> {
  if (findings.length === 0) return { questions: [], dropped: 0, skipped: true };
  const res = await api.call(buildSkepticRequest(findings, claims));
  const { questions, dropped } = parseSkepticOutput(res.text, findings);
  return { questions, dropped, skipped: false };
}
