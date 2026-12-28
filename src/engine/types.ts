/**
 * Engine interface: the only door between the pipeline and a model.
 * Implementations: `firebase` (Gemini via Firebase AI Logic), `mock` (scripted
 * or recorded responses for tests and replay). The orchestrator never knows
 * which one it is talking to.
 */

export type AgentName = 'reader' | 'auditor' | 'skeptic' | 'investor' | 'health' | 'one_prompt';

export type Part =
  | { kind: 'text'; text: string }
  | { kind: 'image'; mimeType: 'image/jpeg' | 'image/png'; base64: string }
  | { kind: 'functionCall'; name: string; args: Record<string, unknown>; thoughtSignature?: string }
  | { kind: 'functionResponse'; name: string; response: Record<string, unknown> };

export interface Turn {
  role: 'user' | 'model';
  parts: Part[];
}

/** Plain JSON Schema subset understood by both Gemini and our validators. */
export type JsonSchema = Record<string, unknown>;

export interface ToolDecl {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface EngineRequest {
  agent: AgentName;
  /** System instruction. Deck text never goes here, only into `contents`. */
  system: string;
  contents: Turn[];
  /** Forces a JSON response matching this schema (not combined with tools). */
  responseSchema?: JsonSchema;
  tools?: ToolDecl[];
  /** 'any' forces a function call; 'auto' lets the model choose. */
  toolMode?: 'auto' | 'any';
  temperature?: number;
  maxOutputTokens?: number;
}

export interface FunctionCall {
  name: string;
  args: Record<string, unknown>;
  /** Opaque token Gemini 3 models attach to a function call; it must be sent back with that call. */
  thoughtSignature?: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface EngineResponse {
  text: string;
  functionCalls: FunctionCall[];
  usage: Usage;
  model: string;
  finishReason: string;
}

export interface Engine {
  readonly id: 'firebase' | 'mock' | 'byok';
  readonly model: string;
  generate(req: EngineRequest, signal?: AbortSignal): Promise<EngineResponse>;
}

export type EngineErrorKind =
  | 'rate_limit' // 429: retry with backoff, honour retry-after
  | 'server' // 500/503: retry with backoff
  | 'network' // fetch failed / offline: retry with backoff
  | 'timeout' // our own per-call timeout fired: retry with backoff
  | 'bad_request' // 400: never retried; caller takes the repair path
  | 'auth' // App Check / permission: never retried
  | 'quota' // daily quota gone: never retried; UI offers replay
  | 'safety' // blocked by model safety filters: never retried
  | 'aborted'; // user pressed Stop: never retried

export class EngineError extends Error {
  readonly kind: EngineErrorKind;
  readonly retryAfterMs: number | undefined;
  readonly status: number | undefined;

  constructor(kind: EngineErrorKind, message: string, opts: { retryAfterMs?: number; status?: number } = {}) {
    super(message);
    this.name = 'EngineError';
    this.kind = kind;
    this.retryAfterMs = opts.retryAfterMs;
    this.status = opts.status;
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}

const RETRYABLE: ReadonlySet<EngineErrorKind> = new Set(['rate_limit', 'server', 'network', 'timeout']);

/** Maps any thrown value to an EngineError so callers handle one type. */
export function toEngineError(err: unknown): EngineError {
  if (err instanceof EngineError) return err;
  if (err instanceof DOMException && err.name === 'AbortError') return new EngineError('aborted', 'Run was cancelled');
  if (err instanceof Error && err.name === 'AbortError') return new EngineError('aborted', 'Run was cancelled');
  const message = err instanceof Error ? err.message : String(err);
  return new EngineError('network', message);
}
