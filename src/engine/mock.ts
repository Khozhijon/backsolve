import { EngineError, type Engine, type EngineRequest, type EngineResponse, type FunctionCall } from './types';
import { requestKey } from './request-key';

/** What a scripted step may return: a response, or an error to throw. */
export type MockReply =
  | { text?: string; json?: unknown; functionCalls?: FunctionCall[]; inputTokens?: number; outputTokens?: number }
  | { error: EngineError };

export type MockResponder = (req: EngineRequest, callIndex: number) => MockReply | Promise<MockReply>;

export interface MockOptions {
  model?: string;
  /** Simulated latency per call in ms (abortable). Default 0. */
  latencyMs?: number;
}

/**
 * Mock engine. Three ways to build one:
 *  - `MockEngine.scripted([...])`: replies in order (tests for retries, repair, failures);
 *  - `MockEngine.fromFixtures(map)`: golden recorded responses keyed by `requestKey(req)` (replay mode);
 *  - `new MockEngine(fn)`: any custom responder.
 */
export class MockEngine implements Engine {
  readonly id = 'mock' as const;
  readonly model: string;
  readonly calls: EngineRequest[] = [];
  private readonly responder: MockResponder;
  private readonly latencyMs: number;

  constructor(responder: MockResponder, opts: MockOptions = {}) {
    this.responder = responder;
    this.model = opts.model ?? 'mock-1';
    this.latencyMs = opts.latencyMs ?? 0;
  }

  static scripted(replies: MockReply[], opts?: MockOptions): MockEngine {
    return new MockEngine((_req, i) => {
      const reply = replies[i];
      if (!reply) return { error: new EngineError('bad_request', `mock script has no reply #${i}`) };
      return reply;
    }, opts);
  }

  static fromFixtures(fixtures: Record<string, MockReply>, opts?: MockOptions): MockEngine {
    return new MockEngine((req) => {
      const key = requestKey(req);
      const reply = fixtures[key];
      if (!reply) return { error: new EngineError('quota', `replay has no recorded response for this request (${key})`) };
      return reply;
    }, opts);
  }

  async generate(req: EngineRequest, signal?: AbortSignal): Promise<EngineResponse> {
    const index = this.calls.length;
    this.calls.push(req);
    if (signal?.aborted) throw new EngineError('aborted', 'Run was cancelled');
    if (this.latencyMs > 0) await abortableDelay(this.latencyMs, signal);
    const reply = await this.responder(req, index);
    if ('error' in reply) throw reply.error;
    const text = reply.text ?? (reply.json !== undefined ? JSON.stringify(reply.json) : '');
    return {
      text,
      functionCalls: reply.functionCalls ?? [],
      usage: { inputTokens: reply.inputTokens ?? 0, outputTokens: reply.outputTokens ?? 0 },
      model: this.model,
      finishReason: reply.functionCalls?.length ? 'TOOL_CALL' : 'STOP',
    };
  }
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new EngineError('aborted', 'Run was cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
