import { describe, expect, it } from 'vitest';
import { MockEngine } from '../src/engine/mock';
import { EngineError, type EngineRequest } from '../src/engine/types';
import { TokenBucket } from '../src/orchestrator/rate-limit';
import { runGraph, type StepDef } from '../src/orchestrator/runner';

/** Fake clock: sleeping advances time, so tests are instant and exact. */
function fakeClock() {
  let t = 0;
  const slept: number[] = [];
  return {
    now: () => t,
    slept,
    sleep: async (ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw signal.reason;
      slept.push(ms);
      t += ms;
    },
    advance: (ms: number) => (t += ms),
  };
}

describe('TokenBucket', () => {
  it('lets a burst through, then paces at the per-minute rate', async () => {
    const c = fakeClock();
    const b = new TokenBucket({ perMinute: 10, burst: 2, now: c.now, sleep: c.sleep });
    await b.acquire();
    await b.acquire();
    expect(c.slept).toEqual([]);
    await b.acquire(); // one token every 6 s
    expect(c.slept).toEqual([6000]);
  });

  it('queues concurrent callers in call order without over-spending', async () => {
    let t = 0;
    const waits: number[] = [];
    const b = new TokenBucket({ perMinute: 60, burst: 1, now: () => t, sleep: async (ms) => void waits.push(ms) });
    await Promise.all([b.acquire(), b.acquire(), b.acquire()]);
    // 1 token/s: the first goes now, the 2nd waits 1 s, the 3rd 2 s.
    expect(waits).toEqual([1000, 2000]);
    t += 3000;
    expect(b.available()).toBeCloseTo(1, 5);
  });

  it('gives the token back when a waiting caller is cancelled', async () => {
    const c = fakeClock();
    const b = new TokenBucket({ perMinute: 60, burst: 1, now: c.now, sleep: c.sleep });
    await b.acquire();
    const ac = new AbortController();
    ac.abort(new Error('stop'));
    await expect(b.acquire(ac.signal)).rejects.toThrow('stop');
    expect(b.available()).toBe(0);
  });

  it('pause() holds every caller after a 429', async () => {
    const c = fakeClock();
    const b = new TokenBucket({ perMinute: 600, burst: 5, now: c.now, sleep: c.sleep });
    b.pause(20_000);
    expect(b.waitMs()).toBe(20_000);
    await b.acquire();
    expect(c.slept[0]).toBe(20_000);
  });

  it('rejects nonsense settings', () => {
    expect(() => new TokenBucket({ perMinute: 0 })).toThrow();
    expect(() => new TokenBucket({ burst: 0 })).toThrow();
  });
});

describe('runner + limiter', () => {
  it('every model call goes through acquire, and a 429 pauses the shared bucket', async () => {
    const c = fakeClock();
    const b = new TokenBucket({ perMinute: 60, burst: 10, now: c.now, sleep: c.sleep });
    let acquired = 0;
    let first = true;
    const engine = new MockEngine(() => {
      if (first) {
        first = false;
        return { error: new EngineError('rate_limit', '429', { retryAfterMs: 15_000 }) };
      }
      return { text: 'ok' };
    });
    const req: EngineRequest = { agent: 'reader', system: 's', contents: [{ role: 'user', parts: [{ kind: 'text', text: 'x' }] }] };
    const steps: StepDef<object>[] = [
      { id: 'a', label: 'A', run: async (_c, api) => void (await api.call(req)) },
      { id: 'b', label: 'B', run: async (_c, api) => void (await api.call(req)) },
    ];
    const run = await runGraph(steps, {}, {
      engine,
      sleep: c.sleep,
      random: () => 0.5,
      acquire: async (s) => {
        acquired++;
        await b.acquire(s);
      },
      onRateLimited: (ms) => b.pause(ms),
    });
    expect(run.status).toBe('done');
    expect(acquired).toBe(3); // 2 calls + 1 retry
    expect(c.slept).toContain(15_000);
  });
});
