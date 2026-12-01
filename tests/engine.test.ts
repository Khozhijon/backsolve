import { describe, expect, it } from 'vitest';
import { MockEngine } from '../src/engine/mock';
import { canonicalJson, requestKey } from '../src/engine/request-key';
import { EngineError, toEngineError, type EngineRequest } from '../src/engine/types';

const req = (text: string): EngineRequest => ({
  agent: 'reader',
  system: 'sys',
  contents: [{ role: 'user', parts: [{ kind: 'text', text }] }],
});

describe('requestKey', () => {
  it('is stable across key order and differs by content', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
    expect(requestKey(req('x'))).toBe(requestKey(req('x')));
    expect(requestKey(req('x'))).not.toBe(requestKey(req('y')));
    expect(requestKey(req('x'))).toMatch(/^reader-[0-9a-f]{16}$/);
  });
});

describe('MockEngine', () => {
  it('plays a script in order and records calls', async () => {
    const engine = MockEngine.scripted([{ json: { ok: 1 }, inputTokens: 10, outputTokens: 2 }, { functionCalls: [{ name: 'f', args: { a: 1 } }] }]);
    const r1 = await engine.generate(req('a'));
    expect(JSON.parse(r1.text)).toEqual({ ok: 1 });
    expect(r1.usage).toEqual({ inputTokens: 10, outputTokens: 2 });
    const r2 = await engine.generate(req('b'));
    expect(r2.functionCalls[0]?.name).toBe('f');
    expect(r2.finishReason).toBe('TOOL_CALL');
    expect(engine.calls).toHaveLength(2);
    await expect(engine.generate(req('c'))).rejects.toBeInstanceOf(EngineError);
  });

  it('replays recorded fixtures by request key and reports a missing one as quota', async () => {
    const engine = MockEngine.fromFixtures({ [requestKey(req('known'))]: { text: 'recorded' } });
    expect((await engine.generate(req('known'))).text).toBe('recorded');
    await expect(engine.generate(req('unknown'))).rejects.toMatchObject({ kind: 'quota' });
  });

  it('honours abort during simulated latency', async () => {
    const engine = MockEngine.scripted([{ text: 'late' }], { latencyMs: 1000 });
    const ac = new AbortController();
    const p = engine.generate(req('a'), ac.signal);
    ac.abort();
    await expect(p).rejects.toMatchObject({ kind: 'aborted' });
  });
});

describe('EngineError', () => {
  it('classifies retryable kinds', () => {
    expect(new EngineError('rate_limit', 'x').retryable).toBe(true);
    expect(new EngineError('server', 'x').retryable).toBe(true);
    expect(new EngineError('bad_request', 'x').retryable).toBe(false);
    expect(new EngineError('quota', 'x').retryable).toBe(false);
    expect(toEngineError(new Error('boom')).kind).toBe('network');
  });
});
