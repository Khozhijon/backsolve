import { sleep as realSleep } from './retry';

/**
 * Shared token bucket in front of every model call (the runner's `acquire`
 * hook). The Reader sends several page batches at once; without a shared
 * limit they all hit the free-tier requests-per-minute cap together, get 429s
 * and then retry in a burst. With the bucket they queue in call order instead.
 *
 * Reservations are taken synchronously in call order (tokens may go below
 * zero), so waiters are served first come, first served. A cancelled waiter
 * gives its token back.
 */

/**
 * Requests per minute. A conservative default for the Gemini free tier; the
 * live limit for the pinned model is checked when the Firebase engine is
 * connected and recorded in DECISIONS.md.
 */
export const DEFAULT_RPM = 10;
/** Calls that may start at once before the per-minute pacing applies. */
export const DEFAULT_BURST = 4;

export interface TokenBucketOptions {
  /** Tokens added per minute. */
  perMinute?: number;
  /** Bucket size: the largest burst. */
  burst?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export class TokenBucket {
  readonly perMinute: number;
  readonly burst: number;
  private tokens: number;
  private last: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private pausedUntil = 0;

  constructor(opts: TokenBucketOptions = {}) {
    this.perMinute = opts.perMinute ?? DEFAULT_RPM;
    this.burst = opts.burst ?? DEFAULT_BURST;
    if (!(this.perMinute > 0) || !(this.burst >= 1)) throw new Error('TokenBucket needs perMinute > 0 and burst >= 1');
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? realSleep;
    this.tokens = this.burst;
    this.last = this.now();
  }

  private get perMs(): number {
    return this.perMinute / 60_000;
  }

  private refill(): void {
    const t = this.now();
    if (t > this.last) {
      this.tokens = Math.min(this.burst, this.tokens + (t - this.last) * this.perMs);
      this.last = t;
    }
  }

  /** Tokens available right now (may be negative while callers are queued). */
  available(): number {
    this.refill();
    return this.tokens;
  }

  /** Milliseconds the next caller would wait. */
  waitMs(): number {
    this.refill();
    const pause = Math.max(0, this.pausedUntil - this.now());
    const deficit = 1 - this.tokens;
    return Math.max(pause, deficit > 0 ? Math.ceil(deficit / this.perMs) : 0);
  }

  /** Waits until a token is free, then takes it. Rejects with the abort reason if cancelled. */
  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    this.refill();
    const pause = Math.max(0, this.pausedUntil - this.now());
    this.tokens -= 1;
    const deficit = -this.tokens;
    const wait = Math.max(pause, deficit > 0 ? Math.ceil(deficit / this.perMs) : 0);
    if (wait <= 0) return;
    try {
      await this.sleep(wait, signal);
    } catch (err) {
      this.tokens += 1;
      throw err;
    }
  }

  /**
   * The server said "slow down" (429 with retry-after): hold every caller,
   * not only the one that got the error, and empty the bucket.
   */
  pause(ms: number): void {
    this.refill();
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms);
    this.tokens = Math.min(this.tokens, 0);
  }
}
