import type { Finding } from '../schema/finding';
import { valuesClose } from '../verify/quote';
import { OUTCOME_WORDS, type RehearsalTurn } from './investor';

/**
 * How a rehearsal turn is worded on screen. The turn itself is left as it was: it goes back to the model as
 * history, and recorded replies must keep replaying.
 */

/** Results a slide got wrong and code recomputed: saying that figure concedes the point. */
const CORRECTIONS = new Set(['implied_market', 'written_product', 'arr_from_mrr']);

/** True when the answer gives the figure the slide should have shown, and nothing new. */
export function concedes(turn: Pick<RehearsalTurn, 'outcome' | 'figures'>, finding: Pick<Finding, 'implied'>): boolean {
  if (turn.outcome !== 'fix_slide' || turn.figures.some((f) => f.status === 'new' && f.material)) return false;
  return turn.figures.some((f) => f.status !== 'on_slides' && finding.implied.some((i) => CORRECTIONS.has(i.key) && valuesClose(i.value, f.value, 0.01)));
}

export function verdictWords(turn: Pick<RehearsalTurn, 'outcome' | 'figures'>, finding: Pick<Finding, 'implied' | 'pages'>): string {
  if (!concedes(turn, finding)) return OUTCOME_WORDS[turn.outcome];
  return `Right: now fix slide ${finding.pages[0] ?? ''}`.trim();
}

const ASKS_TOO = /,\s*(?:but|and|so)\s+(?:what|how|why|where|which|who|when|can|could|do|does|did|is|are|will|would)\b[^?]*\?\s*$/i;

/** The reply without a question of its own, when the follow-up is about to ask it. */
export function replyText(turn: Pick<RehearsalTurn, 'reply' | 'followUp' | 'lowered'>): string {
  // Praise for an answer that code did not accept would contradict the verdict above it.
  if (turn.lowered) return turn.lowered;
  if (!turn.followUp) return turn.reply;
  const sentences = turn.reply.trim().split(/(?<=[.!?])\s+/);
  while (sentences.length > 1 && sentences.at(-1)!.endsWith('?')) sentences.pop();
  const out = sentences.join(' ').replace(ASKS_TOO, '.');
  return out.endsWith('?') ? turn.reply : out;
}
