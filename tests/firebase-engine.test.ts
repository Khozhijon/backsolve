import { describe, expect, it } from 'vitest';
import { FallbackEngine, FirebaseEngine, GEMINI_FALLBACK_MODELS, GEMINI_MODEL, fromWireResponse, mapGeminiError, parseRetryDelayMs, toModelParams, toWireContents, type GeminiModelLike, type WireContent } from '../src/engine/firebase';
import { EngineError, type Engine, type EngineRequest } from '../src/engine/types';

const base: EngineRequest = { agent: 'reader', system: 'SYS', contents: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }] };

const engineWith = (fn: GeminiModelLike['generateContent']) => new FirebaseEngine({ getModel: () => ({ generateContent: fn }), timeoutMs: 5000 });
const sdkError = (status: number | undefined, message: string, details?: Record<string, unknown>[], code?: string) =>
  Object.assign(new Error(message), { name: 'AIError', code, customErrorData: { status, errorDetails: details } });

describe('request mapping', () => {
  it('maps text, images, calls (with their signature) and results; tool results go in a user turn (the API rejects role function)', () => {
    const wire = toWireContents([
      { role: 'user', parts: [{ kind: 'text', text: 'a' }, { kind: 'image', mimeType: 'image/jpeg', base64: 'QQ==' }] },
      { role: 'model', parts: [{ kind: 'functionCall', name: 'f', args: { x: 1 }, thoughtSignature: 'sig' }] },
      { role: 'user', parts: [{ kind: 'functionResponse', name: 'f', response: { ok: true } }] },
      { role: 'user', parts: [{ kind: 'text', text: 'again' }] },
    ]);
    expect(wire.map((c) => c.role)).toEqual(['user', 'model', 'user', 'user']);
    expect(wire[0]!.parts).toEqual([{ text: 'a' }, { inlineData: { mimeType: 'image/jpeg', data: 'QQ==' } }]);
    expect(wire[1]!.parts[0]).toEqual({ functionCall: { name: 'f', args: { x: 1 } }, thoughtSignature: 'sig' });
    expect(wire[2]!.parts[0]).toEqual({ functionResponse: { name: 'f', response: { ok: true } } });
  });

  it('structured output sets JSON mime type and schema; no temperature is sent', () => {
    const p = toModelParams({ ...base, responseSchema: { type: 'object' }, temperature: 0.2, maxOutputTokens: 900 }, 'm');
    expect(p.generationConfig).toEqual({ maxOutputTokens: 900, responseMimeType: 'application/json', responseSchema: { type: 'object' } });
    expect(JSON.stringify(p)).not.toContain('temperature');
    expect(p.tools).toBeUndefined();
  });

  it('tools map to function declarations; toolMode any forces a call', () => {
    const tools = [{ name: 'calc', description: 'd', parameters: { type: 'object' } }];
    expect(toModelParams({ ...base, tools, toolMode: 'any' }, 'm').toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } });
    expect(toModelParams({ ...base, tools }, 'm').toolConfig).toEqual({ functionCallingConfig: { mode: 'AUTO' } });
    expect(toModelParams({ ...base, tools }, 'm').tools![0]!.functionDeclarations[0]!.name).toBe('calc');
  });
});

describe('response parsing', () => {
  it('reads text, skips thought parts, keeps function calls with signatures, counts thinking as output', () => {
    const r = fromWireResponse(
      {
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'secret thinking', thought: true }, { text: '{"a":1}' }, { functionCall: { name: 'f', args: { n: 2 } }, thoughtSignature: 's1' }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30 },
      },
      'gemini-x',
    );
    expect(r.text).toBe('{"a":1}');
    expect(r.functionCalls).toEqual([{ name: 'f', args: { n: 2 }, thoughtSignature: 's1' }]);
    expect(r.usage).toEqual({ inputTokens: 100, outputTokens: 50 });
    expect(r.model).toBe('gemini-x');
    expect(r.finishReason).toBe('STOP');
  });

  it('a call without args gets an empty object; a missing candidate is an empty answer, not a crash', () => {
    expect(fromWireResponse({ candidates: [{ content: { parts: [{ functionCall: { name: 'f' } }] } }] }, 'm').functionCalls[0]!.args).toEqual({});
    const empty = fromWireResponse({}, 'm');
    expect(empty.text).toBe('');
    expect(empty.finishReason).toBe('UNKNOWN');
  });

  it('safety blocks (prompt or answer) are never retried', () => {
    expect(() => fromWireResponse({ promptFeedback: { blockReason: 'SAFETY' } }, 'm')).toThrow(expect.objectContaining({ kind: 'safety' }));
    expect(() => fromWireResponse({ candidates: [{ finishReason: 'PROHIBITED_CONTENT' }] }, 'm')).toThrow(expect.objectContaining({ kind: 'safety' }));
  });

  it('MAX_TOKENS is returned as is, so the caller can use its repair path', () => {
    expect(fromWireResponse({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"a":' }] } }] }, 'm').finishReason).toBe('MAX_TOKENS');
  });
});

describe('error mapping', () => {
  const kind = (e: unknown, s?: AbortSignal) => mapGeminiError(e, s).kind;

  it('429 is a rate limit with the server hint; a daily quota is not retried', () => {
    const rl = mapGeminiError(sdkError(429, 'Resource exhausted', [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '12s' }]));
    expect(rl.kind).toBe('rate_limit');
    expect(rl.retryAfterMs).toBe(12_000);
    expect(rl.retryable).toBe(true);
    expect(kind(sdkError(429, 'Quota exceeded for metric GenerateRequestsPerDayPerProjectPerModel-FreeTier'))).toBe('quota');
    expect(mapGeminiError(sdkError(429, 'x', [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel' }] }])).retryable).toBe(false);
  });

  it('retry delay also comes from the message text', () => {
    expect(parseRetryDelayMs(undefined, 'Please retry in 3.2s.')).toBe(3200);
    expect(parseRetryDelayMs([{ retryDelay: '0.5s' }], '')).toBe(500);
    expect(parseRetryDelayMs(undefined, 'nothing')).toBeUndefined();
  });

  it('5xx is a retryable server error; 400 is the caller\'s repair path; 401/403 are auth', () => {
    expect(kind(sdkError(503, 'overloaded'))).toBe('server');
    expect(mapGeminiError(sdkError(503, 'overloaded')).retryable).toBe(true);
    expect(kind(sdkError(400, 'bad schema'))).toBe('bad_request');
    expect(mapGeminiError(sdkError(400, 'bad schema')).retryable).toBe(false);
    expect(kind(sdkError(403, 'App Check token is invalid'))).toBe('auth');
    expect(mapGeminiError(sdkError(403, 'App Check token is invalid')).message).toMatch(/App Check/);
    expect(kind(sdkError(400, 'API key not valid. Please pass a valid API key.'))).toBe('auth');
    expect(kind(sdkError(401, 'unauthenticated'))).toBe('auth');
  });

  it('API not enabled is auth with a pointer to the console', () => {
    const e = mapGeminiError(sdkError(403, 'Firebase AI Logic API has not been used in project 1 before or it is disabled', undefined, 'api-not-enabled'));
    expect(e.kind).toBe('auth');
    expect(e.message).toMatch(/Firebase console/);
  });

  it('no status: timeouts, aborts and plain network failures', () => {
    expect(kind(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))).toBe('timeout');
    expect(kind(new Error('Request timed out'))).toBe('timeout');
    expect(kind(new TypeError('Failed to fetch'))).toBe('network');
    const ctl = new AbortController();
    ctl.abort();
    expect(kind(Object.assign(new Error('x'), { name: 'AbortError' }), ctl.signal)).toBe('aborted');
  });

  it('an EngineError passes through unchanged', () => {
    const e = new EngineError('quota', 'q');
    expect(mapGeminiError(e)).toBe(e);
  });
});

describe('FirebaseEngine', () => {
  it('sends system, mapped contents and our timeout; returns the parsed response with the pinned model', async () => {
    let seen: { contents: WireContent[] } | undefined;
    let timeout = 0;
    let params: { model?: string; systemInstruction?: string } = {};
    const eng = new FirebaseEngine({
      getModel: (p) => {
        params = p;
        return {
          generateContent: async (r, o) => {
            seen = r;
            timeout = o.timeout;
            return { response: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'hello' }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 } } };
          },
        };
      },
      timeoutMs: 7000,
    });
    const res = await eng.generate(base);
    expect(res.text).toBe('hello');
    expect(eng.id).toBe('firebase');
    expect(eng.model).toBe(GEMINI_MODEL);
    expect(params).toMatchObject({ model: GEMINI_MODEL, systemInstruction: 'SYS' });
    expect(timeout).toBe(7000);
    expect(seen!.contents[0]!.parts[0]).toEqual({ text: 'hi' });
  });

  it('maps a thrown SDK error to an EngineError', async () => {
    const eng = engineWith(async () => {
      throw sdkError(429, 'slow down', [{ retryDelay: '2s' }]);
    });
    await expect(eng.generate(base)).rejects.toMatchObject({ kind: 'rate_limit', retryAfterMs: 2000, status: 429 });
  });

  it('an already-aborted signal never reaches the network; an abort during the call is "aborted"', async () => {
    let called = 0;
    const eng = engineWith(async (_r, o) => {
      called++;
      await new Promise((_res, rej) => o.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
      return { response: {} };
    });
    const pre = new AbortController();
    pre.abort();
    await expect(eng.generate(base, pre.signal)).rejects.toMatchObject({ kind: 'aborted' });
    expect(called).toBe(0);
    const ctl = new AbortController();
    const p = eng.generate(base, ctl.signal);
    ctl.abort();
    await expect(p).rejects.toMatchObject({ kind: 'aborted' });
  });
});

describe('FallbackEngine', () => {
  it('lists each model of the public chain once', () => {
    const chain = [GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS];
    expect(new Set(chain).size).toBe(chain.length);
  });

  const fake = (model: string, outcome: () => Promise<string>, log: string[]): Engine => ({
    id: 'firebase',
    model,
    generate: async () => {
      log.push(model);
      const text = await outcome();
      return { text, functionCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, model, finishReason: 'STOP' };
    },
  });
  const quota = () => Promise.reject(new EngineError('quota', 'daily'));

  it('moves to the next model on a daily-quota error and skips the used-up one afterwards', async () => {
    const log: string[] = [];
    const eng = new FallbackEngine([fake('a', quota, log), fake('b', async () => 'ok-b', log)]);
    expect(eng.model).toBe('a');
    expect((await eng.generate(base)).model).toBe('b');
    expect(eng.model).toBe('b');
    await eng.generate(base);
    expect(log).toEqual(['a', 'b', 'b']);
  });

  it('passes every other error on without switching models', async () => {
    const log: string[] = [];
    const eng = new FallbackEngine([fake('a', () => Promise.reject(new EngineError('rate_limit', 'slow')), log), fake('b', async () => 'ok', log)]);
    await expect(eng.generate(base)).rejects.toMatchObject({ kind: 'rate_limit' });
    expect(log).toEqual(['a']);
  });

  it('reports quota when every model is used up, and stays quota on the next call', async () => {
    const log: string[] = [];
    const eng = new FallbackEngine([fake('a', quota, log), fake('b', quota, log)]);
    await expect(eng.generate(base)).rejects.toMatchObject({ kind: 'quota' });
    await expect(eng.generate(base)).rejects.toMatchObject({ kind: 'quota' });
    expect(log).toEqual(['a', 'b']);
  });

  const silent = () => new Promise<string>(() => {});
  const down = () => Promise.reject(new EngineError('server', 'HTTP 503'));

  it('sets a silent model aside, so the retry goes to the next one', async () => {
    const log: string[] = [];
    const eng = new FallbackEngine([fake('a', silent, log), fake('b', async () => 'ok', log)], 5);
    await expect(eng.generate(base)).rejects.toMatchObject({ kind: 'timeout' });
    expect(eng.model).toBe('b');
    expect((await eng.generate(base)).model).toBe('b');
    expect(log).toEqual(['a', 'b']);
  });

  it('sets a model aside only after two server errors in a row', async () => {
    const log: string[] = [];
    const eng = new FallbackEngine([fake('a', down, log), fake('b', async () => 'ok', log)]);
    await expect(eng.generate(base)).rejects.toMatchObject({ kind: 'server' });
    expect(eng.model).toBe('a');
    await expect(eng.generate(base)).rejects.toMatchObject({ kind: 'server' });
    expect((await eng.generate(base)).model).toBe('b');
    expect(log).toEqual(['a', 'a', 'b']);
  });

  it('starts over when every remaining model has been set aside, and never returns to a used-up one', async () => {
    const log: string[] = [];
    const eng = new FallbackEngine([fake('a', quota, log), fake('b', silent, log), fake('c', silent, log)], 5);
    for (let i = 0; i < 3; i++) await expect(eng.generate(base)).rejects.toMatchObject({ kind: 'timeout' });
    expect(log).toEqual(['a', 'b', 'c', 'b']);
  });

  it('does not set a model aside when the caller cancels', async () => {
    const log: string[] = [];
    const stop = new AbortController();
    const a: Engine = {
      id: 'firebase',
      model: 'a',
      generate: (_req, signal) => new Promise((_res, reject) => signal?.addEventListener('abort', () => reject(new EngineError('aborted', 'Run was cancelled')))),
    };
    const eng = new FallbackEngine([a, fake('b', async () => 'ok', log)]);
    const pending = eng.generate(base, stop.signal);
    stop.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    expect(eng.model).toBe('a');
  });
});
