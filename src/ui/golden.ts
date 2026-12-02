import type { Recording } from '../engine/recording';
import { PIPELINE_VERSION } from '../version';

/**
 * Golden recordings: real Gemini answers to the pipeline's requests for a sample deck, saved by the eval
 * runner as `fixtures/golden/<deck>.json`. The sample buttons replay them with no live call, so a visitor
 * always sees a real run even when the free daily quota is gone. A recording is used only for the pipeline
 * version it was made with; after a prompt change it must be recorded again (tests/golden.test.ts fails
 * until it is).
 */
export interface GoldenFile {
  deck: string;
  model: string;
  pipelineVersion: string;
  recordedAt: string;
  recording: Recording;
}

const files = import.meta.glob<GoldenFile>('../../fixtures/golden/*.json', { import: 'default' });

export async function loadGolden(slug: string): Promise<GoldenFile | undefined> {
  const load = files[`../../fixtures/golden/${slug}.json`];
  if (!load) return undefined;
  const g = await load();
  return g.pipelineVersion === PIPELINE_VERSION ? g : undefined;
}
