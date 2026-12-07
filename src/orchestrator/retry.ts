import { EngineError, toEngineError } from '../engine/types';

/** Retry policy for model calls (architecture §5). */
export interface RetryPolicy {
  /** Retries after the first attempt. */
  maxRetries: number;
  /** First backoff step in ms; doubles each retry. */
  baseDelayMs: number;
  /** Upper bound for one wait, including retry-after. */
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30_000 };

/**
 * A 429 that names no wait is a per-minute limit: retries a few seconds apart all land inside the same
 * minute and the slides are lost. Wait at least this long, doubling (still capped by `maxDelayMs`).
 */
export const RATE_LIMIT_WAIT_MS = 15_000;

export interface RetryRecord {
  attempt: number;
  kind: EngineError['kind'];
  waitMs: number;
  message: string;
}

export interface RetryDeps {
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  random: () => number;
  onRetry?: (rec: RetryRecord) => void;
}

/**
 * Backoff with "equal jitter": half the exponential step is fixed, half random,
 * so parallel callers spread out but never retry instantly. A server's
 * retry-after wins when it is longer.
 */
export function backoffDelay(attempt: number, policy: RetryPolicy, random: () => number, retryAfterMs?: number): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  const jittered = exp / 2 + random() * (exp / 2);
  const wait = Math.max(jittered, retryAfterMs ?? 0);
  return Math.round(Math.min(wait, policy.maxDelayMs));
}

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  policy: RetryPolicy,
  deps: RetryDeps,
  signal?: AbortSignal,
): Promise<{ value: T; retries: RetryRecord[] }> {
  const retries: RetryRecord[] = [];
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new EngineError('aborted', 'Run was cancelled');
    try {
      const value = await fn(attempt);
      return { value, retries };
    } catch (raw) {
      const err = toEngineError(raw);
      if (!err.retryable || attempt >= policy.maxRetries) {
        throw Object.assign(err, { retries });
      }
      const floor = err.retryAfterMs ?? (err.kind === 'rate_limit' ? RATE_LIMIT_WAIT_MS * 2 ** attempt : undefined);
      const waitMs = backoffDelay(attempt, policy, deps.random, floor);
      const rec: RetryRecord = { attempt: attempt + 1, kind: err.kind, waitMs, message: err.message };
      retries.push(rec);
      deps.onRetry?.(rec);
      await deps.sleep(waitMs, signal);
    }
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new EngineError('aborted', 'Run was cancelled'));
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
