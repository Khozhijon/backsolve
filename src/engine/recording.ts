import { requestKey } from './request-key';
import { EngineError, type Engine, type EngineRequest, type EngineResponse } from './types';

/**
 * Record and replay. Wraps an engine: a request whose recorded answer exists is answered from the
 * record with no live call; any other request goes to the inner engine and its answer is recorded.
 *
 * Why it exists: the free Gemini tier allows about 20 calls a day per model, so the evaluation records
 * each live call once and everything else (the rules/reader/auditor ablation rows, a re-run after a
 * quota stop, the sample decks in the public app) replays the record. The ablation configs are
 * prefixes of the full pipeline, so their requests are identical to the full run's and hit the record.
 */

/** Requests are keyed by `requestKey` (agent, prompt, contents, schema, tools); answers are kept whole. */
export type Recording = Record<string, EngineResponse>;

export class RecordingEngine implements Engine {
  readonly id: Engine['id'];
  /** Calls answered from the record / sent live, since this engine was made. */
  replayed = 0;
  live = 0;

  constructor(
    private readonly inner: Engine,
    readonly recording: Recording = {},
    private readonly onRecord?: (key: string, response: EngineResponse) => void | Promise<void>,
  ) {
    this.id = inner.id;
  }

  get model(): string {
    return this.inner.model;
  }

  async generate(req: EngineRequest, signal?: AbortSignal): Promise<EngineResponse> {
    const key = requestKey(req);
    const hit = this.recording[key];
    if (hit) {
      if (signal?.aborted) throw new EngineError('aborted', 'Run was cancelled');
      this.replayed++;
      return structuredClone(hit);
    }
    const res = await this.inner.generate(req, signal);
    this.live++;
    this.recording[key] = res;
    await this.onRecord?.(key, res);
    return structuredClone(res);
  }
}

/** An engine that never answers: the inner engine for a strict replay (a missing record is an error, not a live call). */
export function noLiveEngine(id: Engine['id'], model: string): Engine {
  return {
    id,
    model,
    generate: () => Promise.reject(new EngineError('bad_request', 'replay has no recorded response for this request')),
  };
}
