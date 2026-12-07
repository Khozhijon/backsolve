import {
  EngineError,
  type Engine,
  type EngineRequest,
  type EngineResponse,
  type FunctionCall,
  type Part,
  type Turn,
  toEngineError,
} from './types';

/**
 * Live engine: Gemini through Firebase AI Logic (Gemini Developer API, free tier).
 *
 * This file does not import the Firebase SDK. It talks to a small structural
 * interface (`GeminiModelLike`) that `firebase-init.ts` fills with the real
 * `getGenerativeModel(...)`, so the request mapping, the response parsing and
 * the error mapping are all unit-tested without a network.
 */

/** Pinned on purpose: a floating alias could change behaviour between the dev run and the held-out run. */
export const GEMINI_MODEL = 'gemini-3.5-flash-lite';
/**
 * Used by the public app when the model before one cannot answer: its free daily quota is used up
 * (the free tier is 20 requests a day per model), it stalls, or it keeps failing. Ordered by what
 * answered reliably in live checks. Never used for the pre-registered evaluation run.
 */
export const GEMINI_FALLBACK_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash'] as const;
/** Our own per-call limit; the SDK default is 180 s, which would hide a stuck call for three minutes. */
export const CALL_TIMEOUT_MS = 120_000;
/**
 * In the fallback chain: how long one model may stay silent before the next attempt goes elsewhere.
 * Shorter than the runner's per-call limit, so the runner still sees a `timeout` it can retry.
 * The slowest good answers seen live took a little over 40 s.
 */
export const STALL_MS = 60_000;
/** Server errors in a row after which a model in the fallback chain is set aside. */
const SERVER_ERRORS_BEFORE_SWITCH = 2;

/** Wire-level shapes, as much of them as we use. */
export interface WirePart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}
export interface WireContent {
  role: 'user' | 'model';
  parts: WirePart[];
}
export interface ModelParamsLike {
  model: string;
  systemInstruction: string;
  generationConfig: {
    maxOutputTokens?: number;
    responseMimeType?: string;
    responseSchema?: Record<string, unknown>;
  };
  tools?: { functionDeclarations: { name: string; description: string; parameters: Record<string, unknown> }[] }[];
  toolConfig?: { functionCallingConfig: { mode: 'AUTO' | 'ANY' } };
}
export interface GeminiResponseLike {
  candidates?: { content?: { parts?: WirePart[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}
export interface GeminiModelLike {
  generateContent(request: { contents: WireContent[] }, options: { signal?: AbortSignal; timeout: number }): Promise<{ response: GeminiResponseLike }>;
}
export interface FirebaseEngineDeps {
  getModel(params: ModelParamsLike): GeminiModelLike;
  model?: string;
  timeoutMs?: number;
}

// ---------- request mapping ----------

function toWirePart(p: Part): WirePart {
  switch (p.kind) {
    case 'text':
      return { text: p.text };
    case 'image':
      return { inlineData: { mimeType: p.mimeType, data: p.base64 } };
    case 'functionCall':
      return { functionCall: { name: p.name, args: p.args }, ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}) };
    case 'functionResponse':
      return { functionResponse: { name: p.name, response: p.response } };
  }
}

export function toWireContents(turns: Turn[]): WireContent[] {
  // Tool results go back in a `user` turn: the Gemini Developer API rejects role `function` ("Please use a valid role: user, model").
  return turns.map((t) => ({ role: t.role, parts: t.parts.map(toWirePart) }));
}

export function toModelParams(req: EngineRequest, model: string): ModelParamsLike {
  // `temperature` is deliberately not sent: Gemini 3.x models ignore it and the SDK marks it deprecated.
  const params: ModelParamsLike = {
    model,
    systemInstruction: req.system,
    generationConfig: {
      ...(req.maxOutputTokens ? { maxOutputTokens: req.maxOutputTokens } : {}),
      ...(req.responseSchema ? { responseMimeType: 'application/json', responseSchema: req.responseSchema } : {}),
    },
  };
  if (req.tools && req.tools.length > 0) {
    params.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }];
    params.toolConfig = { functionCallingConfig: { mode: req.toolMode === 'any' ? 'ANY' : 'AUTO' } };
  }
  return params;
}

// ---------- response parsing ----------

const BLOCKED_FINISH = new Set(['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY']);

export function fromWireResponse(res: GeminiResponseLike, model: string): EngineResponse {
  if (res.promptFeedback?.blockReason) {
    throw new EngineError('safety', `The request was blocked by Gemini (${res.promptFeedback.blockReason}).`);
  }
  const cand = res.candidates?.[0];
  const finishReason = cand?.finishReason ?? 'UNKNOWN';
  if (BLOCKED_FINISH.has(finishReason)) {
    throw new EngineError('safety', `The answer was blocked by Gemini (${finishReason}).`);
  }
  let text = '';
  const functionCalls: FunctionCall[] = [];
  for (const part of cand?.content?.parts ?? []) {
    if (part.functionCall) {
      functionCalls.push({
        name: part.functionCall.name,
        args: part.functionCall.args ?? {},
        ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
      });
    } else if (typeof part.text === 'string' && !part.thought) {
      text += part.text;
    }
  }
  const u = res.usageMetadata;
  return {
    text,
    functionCalls,
    // Thinking tokens are billed (and rate-limited) as output, so they count as output here.
    usage: { inputTokens: u?.promptTokenCount ?? 0, outputTokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0) },
    model,
    finishReason,
  };
}

// ---------- error mapping ----------

interface SdkErrorLike {
  name?: string;
  code?: string;
  message?: string;
  customErrorData?: { status?: number; errorDetails?: Record<string, unknown>[] };
}

/** "12s", "0.5s" (RetryInfo) or "Please retry in 12.3s" (message text) to milliseconds. */
export function parseRetryDelayMs(details: Record<string, unknown>[] | undefined, message: string): number | undefined {
  for (const d of details ?? []) {
    const delay = d['retryDelay'];
    if (typeof delay === 'string') {
      const m = /^(\d+(?:\.\d+)?)s$/.exec(delay);
      if (m?.[1]) return Math.ceil(Number(m[1]) * 1000);
    }
  }
  const m = /retry in (\d+(?:\.\d+)?)\s*s/i.exec(message);
  return m?.[1] ? Math.ceil(Number(m[1]) * 1000) : undefined;
}

function mentionsDailyQuota(details: Record<string, unknown>[] | undefined, message: string): boolean {
  const blob = JSON.stringify(details ?? []) + ' ' + message;
  return /PerDay|per day|daily/i.test(blob);
}

/** Maps anything the SDK (or fetch) throws to one of our error kinds. */
export function mapGeminiError(err: unknown, signal?: AbortSignal): EngineError {
  if (err instanceof EngineError) return err;
  if (signal?.aborted) return new EngineError('aborted', 'Run was cancelled');
  const e = (err ?? {}) as SdkErrorLike;
  const message = e.message ?? String(err);
  const status = e.customErrorData?.status;
  const details = e.customErrorData?.errorDetails;
  const opts = (retryAfterMs?: number) => ({ ...(status !== undefined ? { status } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });

  if (e.name === 'AbortError') return new EngineError('timeout', `Gemini did not answer in time (${message})`, opts());
  if (e.code === 'api-not-enabled' || /api.*not.*enabled|has not been used in project|SERVICE_DISABLED/i.test(message)) {
    return new EngineError('auth', 'Firebase AI Logic is not enabled for this project. Enable the Gemini Developer API in the Firebase console.', opts());
  }
  // The same 429 also means the model itself is full ("GEMINI_DEVELOPER_OVERLOADED"). Waiting for our own limit
  // does not help then; as a server error the fallback chain moves on to another model.
  if (status === 429 && /overloaded/i.test(`${JSON.stringify(details ?? [])} ${message}`)) {
    return new EngineError('server', 'Gemini is overloaded right now.', opts(parseRetryDelayMs(details, message)));
  }
  if (status === 429) {
    if (mentionsDailyQuota(details, message)) return new EngineError('quota', 'The free daily quota for Gemini is used up. Try again tomorrow, or open a sample from the recent audits.', opts());
    return new EngineError('rate_limit', 'Gemini rate limit reached; waiting before the next call.', opts(parseRetryDelayMs(details, message)));
  }
  if (status === 401 || status === 403) {
    const appCheck = /app ?check/i.test(message);
    return new EngineError('auth', appCheck ? 'App Check refused this request. Reload the page and try again.' : 'Gemini refused the request (permission).', opts());
  }
  if (status === 400 || status === 404 || status === 413 || status === 422) {
    // A 400 that is really an expired or wrong key is auth; anything else is the caller's repair path.
    if (/api key/i.test(message)) return new EngineError('auth', 'Gemini rejected the API key of this Firebase project.', opts());
    return new EngineError('bad_request', message, opts());
  }
  if (status !== undefined && status >= 500) return new EngineError('server', `Gemini is having trouble (HTTP ${status}).`, opts(parseRetryDelayMs(details, message)));
  if (/timed? ?out|timeout/i.test(message)) return new EngineError('timeout', 'Gemini did not answer in time.', opts());
  return new EngineError('network', message, opts());
}

// ---------- engine ----------

export class FirebaseEngine implements Engine {
  readonly id = 'firebase' as const;
  readonly model: string;
  private readonly getModel: FirebaseEngineDeps['getModel'];
  private readonly timeoutMs: number;

  constructor(deps: FirebaseEngineDeps) {
    this.getModel = deps.getModel;
    this.model = deps.model ?? GEMINI_MODEL;
    this.timeoutMs = deps.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  async generate(req: EngineRequest, signal?: AbortSignal): Promise<EngineResponse> {
    if (signal?.aborted) throw new EngineError('aborted', 'Run was cancelled');
    try {
      const model = this.getModel(toModelParams(req, this.model));
      const { response } = await model.generateContent({ contents: toWireContents(req.contents) }, { ...(signal ? { signal } : {}), timeout: this.timeoutMs });
      return fromWireResponse(response, this.model);
    } catch (err) {
      throw mapGeminiError(err, signal);
    }
  }
}

/**
 * The public app's chain of models.
 *
 * - Daily quota used up (`quota`): the same request moves to the next model at once, and the used-up
 *   model is skipped for the rest of the page's life.
 * - Stall (no answer within `stallMs`) or repeated server errors: the error is passed on, so the retry
 *   layer waits and shows it as usual, but the model is set aside and the retry goes to the next one.
 *   When every remaining model has been set aside, the chain starts over.
 * - Every other error is passed on unchanged and the model keeps its place.
 *
 * Caveat: a conversation that switches model between two calls carries the first
 * model's thought signatures into the second; if that model refuses them it is a
 * `bad_request` and the caller's repair path handles it.
 */
export class FallbackEngine implements Engine {
  readonly id = 'firebase' as const;
  private readonly exhausted = new Set<Engine>();
  private readonly setAside = new Set<Engine>();
  private readonly serverErrors = new Map<Engine, number>();

  constructor(
    private readonly engines: Engine[],
    private readonly stallMs: number = STALL_MS,
  ) {
    if (engines.length === 0) throw new Error('FallbackEngine needs at least one engine');
  }

  /** The model the next call will go to. */
  get model(): string {
    return (this.preferred() ?? this.engines[0]!).model;
  }

  private preferred(): Engine | undefined {
    const left = this.engines.filter((e) => !this.exhausted.has(e));
    return left.find((e) => !this.setAside.has(e)) ?? left[0];
  }

  async generate(req: EngineRequest, signal?: AbortSignal): Promise<EngineResponse> {
    let last: EngineError | undefined;
    for (;;) {
      const engine = this.preferred();
      if (!engine) break;
      if (this.setAside.has(engine)) this.setAside.clear();
      try {
        const response = await this.withStallLimit(engine, req, signal);
        this.serverErrors.delete(engine);
        return response;
      } catch (err) {
        const e = toEngineError(err);
        if (e.kind === 'quota') {
          this.exhausted.add(engine);
          last = e;
          continue;
        }
        if (e.kind === 'timeout') this.setAside.add(engine);
        if (e.kind === 'server') {
          const count = (this.serverErrors.get(engine) ?? 0) + 1;
          this.serverErrors.set(engine, count);
          if (count >= SERVER_ERRORS_BEFORE_SWITCH) {
            this.serverErrors.delete(engine);
            this.setAside.add(engine);
          }
        }
        throw e;
      }
    }
    throw last ?? new EngineError('quota', 'The free daily quota is used up for every model this app can use. Try again tomorrow, or open a sample from the recent audits.');
  }

  private async withStallLimit(engine: Engine, req: EngineRequest, signal?: AbortSignal): Promise<EngineResponse> {
    const stall = new AbortController();
    const stalled = new Promise<never>((_, reject) => {
      stall.signal.addEventListener('abort', () => reject(new EngineError('timeout', `${engine.model} did not answer within ${Math.round(this.stallMs / 1000)} s`)), { once: true });
    });
    const timer = setTimeout(() => stall.abort(), this.stallMs);
    try {
      return await Promise.race([stalled, engine.generate(req, signal ? AbortSignal.any([signal, stall.signal]) : stall.signal)]);
    } finally {
      clearTimeout(timer);
    }
  }
}
