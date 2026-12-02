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
export const GEMINI_MODEL = 'gemini-3.8-flash';
/**
 * Tried in this order by the public app when the free daily quota of the model before it is used up
 * (the free tier is 20 requests a day per model). Never used for the pre-registered evaluation run.
 */
export const GEMINI_FALLBACK_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'] as const;
/** Our own per-call limit; the SDK default is 180 s, which would hide a stuck call for three minutes. */
export const CALL_TIMEOUT_MS = 120_000;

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
  role: 'user' | 'model' | 'function';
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
  return turns.map((t) => ({
    // Tool results go back in a `function` turn; everything else keeps its own role.
    role: t.role === 'user' && t.parts.length > 0 && t.parts.every((p) => p.kind === 'functionResponse') ? 'function' : t.role,
    parts: t.parts.map(toWirePart),
  }));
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
 * Runs the same request on the next model when one model's daily quota is used up.
 * Only a daily-quota error (`quota`) switches models; every other error is passed on
 * so the retry layer and the repair path behave as with a single model. A model that
 * reported its quota used up is skipped for the rest of the page's life.
 *
 * Caveat: a conversation that switches model between two calls carries the first
 * model's thought signatures into the second; if that model refuses them it is a
 * `bad_request` and the caller's repair path handles it.
 */
export class FallbackEngine implements Engine {
  readonly id = 'firebase' as const;
  private readonly exhausted = new Set<number>();

  constructor(private readonly engines: Engine[]) {
    if (engines.length === 0) throw new Error('FallbackEngine needs at least one engine');
  }

  get model(): string {
    const i = this.engines.findIndex((_, k) => !this.exhausted.has(k));
    return this.engines[i === -1 ? 0 : i]!.model;
  }

  async generate(req: EngineRequest, signal?: AbortSignal): Promise<EngineResponse> {
    let last: EngineError | undefined;
    for (const [i, engine] of this.engines.entries()) {
      if (this.exhausted.has(i)) continue;
      try {
        return await engine.generate(req, signal);
      } catch (err) {
        const e = toEngineError(err);
        if (e.kind !== 'quota') throw e;
        this.exhausted.add(i);
        last = e;
      }
    }
    throw last ?? new EngineError('quota', 'The free daily quota is used up for every model this app can use. Try again tomorrow, or open a sample from the recent audits.');
  }
}
