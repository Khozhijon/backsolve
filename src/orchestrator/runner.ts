import { EngineError, toEngineError, type Engine, type EngineRequest, type EngineResponse } from '../engine/types';
import { DEFAULT_RETRY, sleep as realSleep, withRetry, type RetryPolicy, type RetryRecord } from './retry';

/**
 * Orchestrator: runs a step graph, streams state as events, and owns every
 * model call (retries, per-call timeout, cancellation, trace). Agents and
 * deterministic steps are plain `StepDef`s; the runner does not know which is
 * which. Pure TypeScript with injected engine and clock, so the same code can
 * move into a server worker unchanged.
 */

export type StepStatus = 'queued' | 'running' | 'done' | 'failed' | 'skipped' | 'cancelled';

export interface StepApi {
  /** Model call with retries, timeout, cancellation and a trace record. */
  call(req: EngineRequest, opts?: { timeoutMs?: number }): Promise<EngineResponse>;
  /** Stream a partial result (e.g. findings as they appear) to the UI. */
  partial(payload: unknown): void;
  readonly signal: AbortSignal;
}

export interface StepDef<C> {
  id: string;
  label: string;
  dependsOn?: string[];
  /** Run even if a dependency failed (the step copes with missing input). */
  tolerateFailedDeps?: boolean;
  /** Returns a short summary for the run view, e.g. "41 claims · 3 calls". */
  run(ctx: C, api: StepApi): Promise<string | void>;
}

export interface CallRecord {
  id: number;
  step: string;
  agent: EngineRequest['agent'];
  model: string;
  startedAt: number;
  endedAt: number;
  inputTokens: number;
  outputTokens: number;
  retries: RetryRecord[];
  cached: boolean;
  status: 'ok' | 'error';
  /** What the model sent back, shortened, for the trace. Absent when the call failed. */
  returned?: string;
  errorKind?: EngineError['kind'];
  errorMessage?: string;
}

export type RunStatus = 'done' | 'partial' | 'cancelled';

const RETURN_CHARS = 1500;

/** A model answer as the trace shows it: each function call with its arguments, then any text. */
export function describeReturn(res: { text: string; functionCalls: { name: string; args: unknown }[] }): string {
  const out = [...res.functionCalls.map((c) => `${c.name}(${JSON.stringify(c.args)})`), ...(res.text.trim() ? [res.text.trim()] : [])].join('\n');
  return out.length > RETURN_CHARS ? `${out.slice(0, RETURN_CHARS)}… (${(out.length - RETURN_CHARS).toLocaleString('en-US')} more characters)` : out;
}

export type RunEvent =
  | { type: 'run_started'; at: number; steps: { id: string; label: string }[] }
  | { type: 'step'; at: number; id: string; status: StepStatus; summary?: string; error?: string }
  | { type: 'retry'; at: number; step: string; record: RetryRecord }
  | { type: 'call'; at: number; record: CallRecord }
  | { type: 'partial'; at: number; step: string; payload: unknown }
  | { type: 'run_finished'; at: number; status: RunStatus; totals: RunTotals };

export interface RunTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  retries: number;
  ms: number;
}

export interface RunResult {
  status: RunStatus;
  steps: Record<string, { status: StepStatus; summary?: string; error?: string }>;
  calls: CallRecord[];
  totals: RunTotals;
}

export interface RunnerDeps {
  engine: Engine;
  retry?: RetryPolicy;
  /** Default per-call timeout. */
  callTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  /** Hook for the shared rate limiter; resolves when a call may start. */
  acquire?: (signal: AbortSignal) => Promise<void>;
  /** Told when a call is retried after a rate-limit error (e.g. to pause the shared limiter). */
  onRateLimited?: (waitMs: number) => void;
  onEvent?: (ev: RunEvent) => void;
}

export const DEFAULT_CALL_TIMEOUT_MS = 90_000;

export function validateGraph<C>(steps: StepDef<C>[]): void {
  const ids = new Set<string>();
  for (const s of steps) {
    if (ids.has(s.id)) throw new Error(`duplicate step id: ${s.id}`);
    ids.add(s.id);
  }
  for (const s of steps) {
    for (const d of s.dependsOn ?? []) {
      if (!ids.has(d)) throw new Error(`step ${s.id} depends on unknown step ${d}`);
    }
  }
  // Cycle check (DFS).
  const byId = new Map(steps.map((s) => [s.id, s]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string, path: string[]) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw new Error(`cycle in step graph: ${[...path, id].join(' → ')}`);
    state.set(id, 1);
    for (const d of byId.get(id)?.dependsOn ?? []) visit(d, [...path, id]);
    state.set(id, 2);
  };
  for (const s of steps) visit(s.id, []);
}

export async function runGraph<C>(steps: StepDef<C>[], ctx: C, deps: RunnerDeps, signal?: AbortSignal): Promise<RunResult> {
  validateGraph(steps);
  const now = deps.now ?? Date.now;
  const sleepFn = deps.sleep ?? realSleep;
  const random = deps.random ?? Math.random;
  const policy = deps.retry ?? DEFAULT_RETRY;
  const emit = (ev: RunEvent) => deps.onEvent?.(ev);

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  const runSignal = controller.signal;

  const startedAt = now();
  const status = new Map<string, StepStatus>(steps.map((s) => [s.id, 'queued']));
  const results: RunResult['steps'] = Object.fromEntries(steps.map((s) => [s.id, { status: 'queued' as StepStatus }]));
  const calls: CallRecord[] = [];
  let callSeq = 0;

  const setStatus = (id: string, st: StepStatus, extra: { summary?: string; error?: string } = {}) => {
    status.set(id, st);
    results[id] = { status: st, ...extra };
    emit({ type: 'step', at: now(), id, status: st, ...extra });
  };

  emit({ type: 'run_started', at: startedAt, steps: steps.map((s) => ({ id: s.id, label: s.label })) });

  const makeApi = (step: StepDef<C>): StepApi => ({
    signal: runSignal,
    partial: (payload) => emit({ type: 'partial', at: now(), step: step.id, payload }),
    call: async (req, opts) => {
      const id = ++callSeq;
      const t0 = now();
      const timeoutMs = opts?.timeoutMs ?? deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
      const record: CallRecord = {
        id,
        step: step.id,
        agent: req.agent,
        model: deps.engine.model,
        startedAt: t0,
        endedAt: t0,
        inputTokens: 0,
        outputTokens: 0,
        retries: [],
        cached: false,
        status: 'ok',
      };
      try {
        const { value, retries } = await withRetry(
          async () => {
            if (deps.acquire) await deps.acquire(runSignal);
            return callWithTimeout(deps.engine, req, runSignal, timeoutMs);
          },
          policy,
          {
            sleep: sleepFn,
            random,
            onRetry: (rec) => {
              if (rec.kind === 'rate_limit') deps.onRateLimited?.(rec.waitMs);
              emit({ type: 'retry', at: now(), step: step.id, record: rec });
            },
          },
          runSignal,
        );
        record.retries = retries;
        record.inputTokens = value.usage.inputTokens;
        record.outputTokens = value.usage.outputTokens;
        record.model = value.model;
        record.returned = describeReturn(value);
        return value;
      } catch (raw) {
        const err = toEngineError(raw);
        record.status = 'error';
        record.errorKind = err.kind;
        record.errorMessage = err.message;
        record.retries = (raw as { retries?: RetryRecord[] }).retries ?? [];
        throw err;
      } finally {
        record.endedAt = now();
        calls.push(record);
        emit({ type: 'call', at: record.endedAt, record });
      }
    },
  });

  const isSettled = (st: StepStatus) => st !== 'queued' && st !== 'running';
  const running = new Map<string, Promise<void>>();

  const runStep = async (step: StepDef<C>) => {
    setStatus(step.id, 'running');
    try {
      const summary = await step.run(ctx, makeApi(step));
      if (runSignal.aborted) setStatus(step.id, 'cancelled');
      else setStatus(step.id, 'done', summary ? { summary } : {});
    } catch (raw) {
      const err = toEngineError(raw);
      if (err.kind === 'aborted' || runSignal.aborted) setStatus(step.id, 'cancelled');
      else setStatus(step.id, 'failed', { error: raw instanceof Error ? raw.message : String(raw) });
    }
  };

  // Scheduler: start every step whose dependencies are settled; independent steps run in parallel.
  for (;;) {
    if (runSignal.aborted) {
      for (const s of steps) if (status.get(s.id) === 'queued') setStatus(s.id, 'cancelled');
    } else {
      for (const s of steps) {
        if (status.get(s.id) !== 'queued') continue;
        const depStates = (s.dependsOn ?? []).map((d) => status.get(d)!);
        if (!depStates.every(isSettled)) continue;
        const blocked = depStates.some((d) => d === 'failed' || d === 'skipped' || d === 'cancelled');
        if (blocked && !s.tolerateFailedDeps) {
          setStatus(s.id, depStates.includes('cancelled') ? 'cancelled' : 'skipped', {
            error: 'a step it depends on did not finish',
          });
          continue;
        }
        const p = runStep(s).finally(() => running.delete(s.id));
        running.set(s.id, p);
      }
    }
    if (running.size === 0) {
      // Skipping may have unblocked nothing new; stop when nothing is queued or running.
      if (![...status.values()].includes('queued')) break;
      // A queued step whose deps were just skipped needs another pass.
      continue;
    }
    await Promise.race(running.values());
  }

  signal?.removeEventListener('abort', onOuterAbort);

  const finalStates = [...status.values()];
  const runStatus: RunStatus = runSignal.aborted
    ? 'cancelled'
    : finalStates.every((s) => s === 'done')
      ? 'done'
      : 'partial';
  const totals: RunTotals = {
    calls: calls.length,
    inputTokens: calls.reduce((a, c) => a + c.inputTokens, 0),
    outputTokens: calls.reduce((a, c) => a + c.outputTokens, 0),
    retries: calls.reduce((a, c) => a + c.retries.length, 0),
    ms: now() - startedAt,
  };
  emit({ type: 'run_finished', at: now(), status: runStatus, totals });
  return { status: runStatus, steps: results, calls, totals };
}

async function callWithTimeout(engine: Engine, req: EngineRequest, runSignal: AbortSignal, timeoutMs: number): Promise<EngineResponse> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  const combined = AbortSignal.any([runSignal, timeout.signal]);
  try {
    return await Promise.race([
      engine.generate(req, combined),
      new Promise<never>((_, reject) => {
        const onAbort = () =>
          reject(
            runSignal.aborted
              ? new EngineError('aborted', 'Run was cancelled')
              : new EngineError('timeout', `model call took longer than ${timeoutMs} ms`),
          );
        if (combined.aborted) onAbort();
        else combined.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
