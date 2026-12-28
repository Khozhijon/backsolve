import type { Recording } from '../engine/recording';
import { PIPELINE_VERSION } from '../version';

/**
 * Ready-made answers for the sample decks, with the real model replies recorded for them, so a visitor can
 * try a rehearsal when the free daily quota is gone. Any other answer goes to the live model.
 * `problem` is the finding's name (see memory/versions.ts); `turn` is how many answers came before.
 */
export const SAMPLE_ANSWERS: Record<string, { problem: string; turn: number; answer: string }[]> = {
  platewren: [
    { problem: 'bottom_up_market|market size does not multiply out|sam', turn: 0, answer: 'We count bars and cafés too, so it is really 260,000 locations.' },
    { problem: 'bottom_up_market|market size does not multiply out|sam', turn: 0, answer: 'That is a typo. The slide should say $475M.' },
    { problem: 'bottom_up_market|market size does not multiply out|sam', turn: 1, answer: 'It is our own estimate. Trust us, the market is huge.' },
    { problem: 'runway|runway does not match cash ÷ burn', turn: 0, answer: 'We plan to cut burn to $135K a month from January.' },
    { problem: 'unit_economics|unit economics do not follow from their inputs', turn: 0, answer: 'We count LTV on revenue because our margin is still improving.' },
  ],
};

export interface RehearsalFile {
  deck: string;
  model: string;
  pipelineVersion: string;
  recordedAt: string;
  recording: Recording;
}

const files = import.meta.glob<RehearsalFile>('../../fixtures/golden/rehearsal/*.json', { import: 'default' });

export async function loadRehearsal(slug: string): Promise<RehearsalFile | undefined> {
  const load = files[`../../fixtures/golden/rehearsal/${slug}.json`];
  if (!load) return undefined;
  const g = await load();
  return g.pipelineVersion === PIPELINE_VERSION ? g : undefined;
}
