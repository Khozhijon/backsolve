import { describe, expect, it } from 'vitest';
import { MockEngine } from '../src/engine/mock';
import { EngineError, type EngineRequest } from '../src/engine/types';
import { backoffDelay, DEFAULT_RETRY } from '../src/orchestrator/retry';
import { runGraph, validateGraph, type RunEvent, type StepDef } from '../src/orchestrator/runner';

const req: EngineRequest = { agent: 'reader', system: 's', contents: [{ role: 'user', parts: [{ kind: 'text', text: 'p' }] }] };
const noSleep = async () => {};
const fixedRandom = () => 0.5;

describe('backoffDelay', () => {
  it('grows exponentially with equal jitter and honours retry-after and the cap', () => {
    const p = { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30_000 };
    expect(backoffDelay(0, p, () => 0)).toBe(500);
    expect(backoffDelay(0, p, () => 1)).toBe(1000);
    expect(backoffDelay(2, p, () => 0)).toBe(2000);
    expect(backoffDelay(0, p, () => 0, 7000)).toBe(7000);
    expect(backoffDelay(10, p, () => 1, 99_000)).toBe(30_000);
  });
});

describe('validateGraph', () => {
  it('rejects unknown deps, duplicates and cycles', () => {
    const run = async () => {};
    expect(() => validateGraph([{ id: 'a', label: 'A', dependsOn: ['x'], run }])).toThrow(/unknown/);
    expect(() => validateGraph([{ id: 'a', label: 'A', run }, { id: 'a', label: 'A', run }])).toThrow(/duplicate/);
    expect(() =>
      validateGraph([
        { id: 'a', label: 'A', dependsOn: ['b'], run },
        { id: 'b', label: 'B', dependsOn: ['a'], run },
      ]),
    ).toThrow(/cycle/);
  });
});

describe('runGraph', () => {
  it('runs steps in dependency order, independent ones in parallel, and streams events', async () => {
    const order: string[] = [];
    const events: RunEvent[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    const step = (id: string, dependsOn: string[] = []): StepDef<object> => ({
      id,
      label: id,
      dependsOn,
      run: async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 5));
        order.push(id);
        concurrent--;
        return `${id} ok`;
      },
    });
    const result = await runGraph([step('ingest'), step('a', ['ingest']), step('b', ['ingest']), step('report', ['a', 'b'])], {}, {
      engine: MockEngine.scripted([]),
      onEvent: (e) => events.push(e),
    });
    expect(result.status).toBe('done');
    expect(order[0]).toBe('ingest');
    expect(order[3]).toBe('report');
    expect(maxConcurrent).toBe(2);
    expect(result.steps.report).toEqual({ status: 'done', summary: 'report ok' });
    expect(events[0]?.type).toBe('run_started');
    expect(events.at(-1)?.type).toBe('run_finished');
  });

  it('retries a 429 then succeeds, recording retries and tokens in the trace', async () => {
    const engine = MockEngine.scripted([
      { error: new EngineError('rate_limit', '429', { retryAfterMs: 4000, status: 429 }) },
      { text: 'ok', inputTokens: 100, outputTokens: 20 },
    ]);
    const waits: number[] = [];
    const result = await runGraph(
      [{ id: 'reader', label: 'Reader', run: async (_c, api) => void (await api.call(req)) }],
      {},
      { engine, random: fixedRandom, sleep: async (ms) => void waits.push(ms) },
    );
    expect(result.status).toBe('done');
    expect(waits).toEqual([4000]);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toMatchObject({ status: 'ok', inputTokens: 100, outputTokens: 20 });
    expect(result.calls[0]?.retries).toHaveLength(1);
    expect(result.totals).toMatchObject({ calls: 1, retries: 1, inputTokens: 100 });
  });

  it('gives up after maxRetries and marks the step failed; the run is partial', async () => {
    const err = () => ({ error: new EngineError('server', '503', { status: 503 }) });
    const engine = MockEngine.scripted([err(), err(), err(), err()]);
    const result = await runGraph(
      [{ id: 'reader', label: 'Reader', run: async (_c, api) => void (await api.call(req)) }],
      {},
      { engine, sleep: noSleep, random: fixedRandom },
    );
    expect(engine.calls).toHaveLength(DEFAULT_RETRY.maxRetries + 1);
    expect(result.steps.reader?.status).toBe('failed');
    expect(result.status).toBe('partial');
    expect(result.calls[0]).toMatchObject({ status: 'error', errorKind: 'server' });
  });

  it('never retries a bad request (that path is schema repair, owned by the agent)', async () => {
    const engine = MockEngine.scripted([{ error: new EngineError('bad_request', 'schema', { status: 400 }) }]);
    const result = await runGraph(
      [{ id: 'reader', label: 'Reader', run: async (_c, api) => void (await api.call(req)) }],
      {},
      { engine, sleep: noSleep },
    );
    expect(engine.calls).toHaveLength(1);
    expect(result.steps.reader?.status).toBe('failed');
  });

  it('skips dependents of a failed step but runs steps that tolerate failure', async () => {
    const ran: string[] = [];
    const result = await runGraph(
      [
        { id: 'reader', label: 'R', run: async () => { throw new Error('page unreadable'); } },
        { id: 'auditor', label: 'A', dependsOn: ['reader'], run: async () => void ran.push('auditor') },
        { id: 'skeptic', label: 'S', dependsOn: ['auditor'], run: async () => void ran.push('skeptic') },
        { id: 'report', label: 'Rep', dependsOn: ['skeptic'], tolerateFailedDeps: true, run: async () => void ran.push('report') },
      ],
      {},
      { engine: MockEngine.scripted([]) },
    );
    expect(ran).toEqual(['report']);
    expect(result.steps.auditor?.status).toBe('skipped');
    expect(result.steps.skeptic?.status).toBe('skipped');
    expect(result.steps.report?.status).toBe('done');
    expect(result.status).toBe('partial');
  });

  it('turns a slow call into a timeout and retries it', async () => {
    let n = 0;
    const engine = new MockEngine(async () => {
      n++;
      if (n === 1) await new Promise((r) => setTimeout(r, 200));
      return { text: 'fast' };
    });
    const result = await runGraph(
      [{ id: 'reader', label: 'R', run: async (_c, api) => (await api.call(req, { timeoutMs: 20 })).text }],
      {},
      { engine, sleep: noSleep },
    );
    expect(result.steps.reader).toMatchObject({ status: 'done', summary: 'fast' });
    expect(result.calls[0]?.retries[0]?.kind).toBe('timeout');
  });

  it('cancels a running call and the queued steps when the user presses Stop', async () => {
    const engine = MockEngine.scripted([{ text: 'never' }], { latencyMs: 5000 });
    const ac = new AbortController();
    const p = runGraph(
      [
        { id: 'reader', label: 'R', run: async (_c, api) => void (await api.call(req)) },
        { id: 'auditor', label: 'A', dependsOn: ['reader'], run: async () => {} },
      ],
      {},
      { engine },
      ac.signal,
    );
    setTimeout(() => ac.abort(), 10);
    const result = await p;
    expect(result.status).toBe('cancelled');
    expect(result.steps.reader?.status).toBe('cancelled');
    expect(result.steps.auditor?.status).toBe('cancelled');
  });

  it('streams partial results from a step', async () => {
    const partials: unknown[] = [];
    await runGraph(
      [{ id: 'auditor', label: 'A', run: async (_c, api) => { api.partial({ finding: 1 }); api.partial({ finding: 2 }); } }],
      {},
      { engine: MockEngine.scripted([]), onEvent: (e) => e.type === 'partial' && partials.push(e.payload) },
    );
    expect(partials).toEqual([{ finding: 1 }, { finding: 2 }]);
  });
});
