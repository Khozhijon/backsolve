import { noLiveEngine, RecordingEngine, type Recording } from '../engine/recording';
import type { Engine, EngineResponse } from '../engine/types';
import type { Deck } from '../ingest/types';
import type { TokenBucket } from '../orchestrator/rate-limit';
import { interruption } from '../pipeline/interrupted';
import { auditOnePrompt } from '../pipeline/one-prompt';
import { ABLATION, auditDeck, type AblationConfig } from '../pipeline/pipeline';
import { PIPELINE_VERSION } from '../version';

/** What the eval page does for one deck, apart from the page itself, so tests can run it with a mock engine. */

export type EvalSet = 'dev' | 'heldout' | 'fresh' | 'real';
export type EvalConfig = AblationConfig | 'one_prompt';

const ABLATION_CONFIGS = Object.keys(ABLATION) as AblationConfig[];
export const EVAL_CONFIGS: EvalConfig[] = [...ABLATION_CONFIGS, 'one_prompt'];
/** Fixed so a re-run months later scores the same way (runway and "as of" checks use it). */
export const EVAL_AS_OF_YEAR = 2026;

/**
 * The "fresh" set compares the pipeline with one prompt, so both are on. Only they call the model live
 * (full once, one_prompt once); the ablation rows replay full's answers and cost nothing.
 */
export const defaultConfigs = (set: EvalSet): EvalConfig[] =>
  set === 'real' ? ['full', 'one_prompt'] : set === 'fresh' ? [...EVAL_CONFIGS] : [...ABLATION_CONFIGS];

export interface EvalIO {
  /** Answers already recorded for a deck: the pipeline's, or (with `config`) the baseline's own file. */
  recording(slug: string, config?: 'one_prompt'): Promise<{ key: string; response: EngineResponse }[]>;
  record(slug: string, key: string, response: EngineResponse, config?: 'one_prompt'): Promise<void>;
  save(file: string, body: object): Promise<{ ok: boolean; saved?: string; error?: string }>;
}

export interface RowPatch {
  status: 'running' | 'saved' | 'failed';
  calls?: number;
  seconds?: number;
  counts?: string;
  note?: string;
}

export interface DeckRun {
  slug: string;
  deck: Deck;
  images: Map<number, string>;
  configs: EvalConfig[];
  /** Files already saved under this run label. */
  saved: Set<string>;
  engine: Engine;
  io: EvalIO;
  limiter?: TokenBucket;
  onRow(config: EvalConfig, patch: RowPatch): void;
}

/**
 * The largest chosen pipeline config runs live and the smaller ones replay its record. `one_prompt` is another
 * prompt altogether: it runs live whatever else is chosen, with its own record, never the pipeline's.
 * Throws when a live run is cut short, so no later deck spends calls the same way.
 */
export async function runDeck({ slug, deck, images, configs, saved, engine, io, limiter, onRow }: DeckRun): Promise<void> {
  const pipeline = ABLATION_CONFIGS.filter((c) => configs.includes(c)).reverse();
  const order: EvalConfig[] = [...pipeline, ...(configs.includes('one_prompt') ? (['one_prompt'] as const) : [])];
  const recorderFor = async (config?: 'one_prompt') => {
    const store: Recording = Object.fromEntries((await io.recording(slug, config)).map((e) => [e.key, e.response]));
    return { store, recorder: new RecordingEngine(engine, store, (key, response) => io.record(slug, key, response, config)) };
  };
  const full = await recorderFor();
  const replayer = new RecordingEngine(noLiveEngine(engine.id, engine.model), full.store);

  for (const config of order) {
    const file = `${slug}.${config}.json`;
    if (saved.has(file)) {
      onRow(config, { status: 'saved', note: 'already saved; skipped' });
      continue;
    }
    onRow(config, { status: 'running' });
    const baseline = config === 'one_prompt';
    const isLive = baseline || config === pipeline[0];
    const recorder = baseline ? (await recorderFor('one_prompt')).recorder : full.recorder;
    const withImages = images.size ? { images } : {};
    const settings = baseline ? {} : { asOfYear: EVAL_AS_OF_YEAR, ...ABLATION[config] };
    const hooks = isLive && limiter ? { limiter } : {};
    const { report, run } = baseline
      ? await auditOnePrompt(deck, recorder, withImages, hooks)
      : await auditDeck(deck, isLive ? recorder : replayer, { ...settings, ...withImages }, hooks);
    const stats = { calls: run.totals.calls, seconds: Math.round(run.totals.ms / 100) / 10 };
    // A report is built even when calls fail. One cut short by the quota or the service must not be saved:
    // saved files are never overwritten and a resumed run would skip it.
    const cut = isLive ? interruption(run) : undefined;
    if (!report || cut) {
      onRow(config, { ...stats, status: 'failed', note: cut ?? run.status });
      if (isLive) throw new Error(`Stopped at ${slug}.${config} (${cut ?? run.status}). Recorded answers are kept; run again with the same label after the quota resets.`);
      continue;
    }
    const out = await io.save(file, {
      config,
      report,
      trace: run,
      opts: settings,
      engine: engine.id,
      model: report.model,
      pipelineVersion: PIPELINE_VERSION,
      replayed: !isLive,
      liveCallsThisSession: isLive ? recorder.live : 0,
    });
    onRow(config, {
      ...stats,
      status: out.ok ? 'saved' : 'failed',
      counts: `${report.counts.high} H · ${report.counts.medium} M · ${report.counts.low} L`,
      note: `${isLive ? 'live' : 'replay'}: ${out.saved ?? out.error ?? ''}`,
    });
  }
}
