import { Fragment } from 'preact';
import type { CallRecord, RunResult } from '../orchestrator/runner';
import { fmtMs } from './format';

export interface TraceRow {
  id: number;
  step: string;
  agent: string;
  /** Start time relative to the first call. */
  atMs: number;
  ms: number;
  inputTokens: number;
  outputTokens: number;
  retries: number;
  /** What the retries were for, e.g. "rate_limit ×2". */
  retryNote: string;
  status: CallRecord['status'];
  cached: boolean;
  error?: string;
  returned?: string;
}

/** Flattens a run into one row per model call, in start order (unit-tested). */
export function traceRows(run: Pick<RunResult, 'calls'>): TraceRow[] {
  const calls = [...run.calls].sort((a, b) => a.startedAt - b.startedAt || a.id - b.id);
  const t0 = calls[0]?.startedAt ?? 0;
  return calls.map((c) => {
    const kinds = new Map<string, number>();
    for (const r of c.retries) kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + 1);
    const retryNote = [...kinds].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(', ');
    return {
      id: c.id,
      step: c.step,
      agent: c.agent,
      atMs: c.startedAt - t0,
      ms: c.endedAt - c.startedAt,
      inputTokens: c.inputTokens,
      outputTokens: c.outputTokens,
      retries: c.retries.length,
      retryNote,
      status: c.status,
      cached: c.cached,
      ...(c.returned ? { returned: c.returned } : {}),
      ...(c.status === 'error' ? { error: [c.errorKind, c.errorMessage].filter(Boolean).join(': ') } : {}),
    };
  });
}

/** Per-call trace under the report: what was called, when, how long, how many tokens, what was retried. */
export function TraceView({ run, replayed = false }: { run: RunResult; replayed?: boolean }) {
  const rows = traceRows(run);
  if (rows.length === 0) return null;
  const errors = rows.filter((r) => r.status === 'error').length;
  return (
    <details class="trace">
      <summary>
        Trace: {rows.length} model calls · {(run.totals.inputTokens + run.totals.outputTokens).toLocaleString('en-US')} tokens · {run.totals.retries} retries
        {errors > 0 ? ` · ${errors} failed` : ''}
      </summary>
      <div class="trace-wrap" tabindex={0} role="region" aria-label="Every model step, scrollable">
        <table>
          <thead>
            <tr>
              <th scope="col">#</th>
              <th scope="col">Step</th>
              <th scope="col">Agent</th>
              {!replayed && <th scope="col">Start</th>}
              {!replayed && <th scope="col">Took</th>}
              <th scope="col">Tokens in / out</th>
              <th scope="col">Retries</th>
              <th scope="col">Result</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <Fragment key={r.id}>
              <tr class={r.status}>
                <td>{r.id}</td>
                <td>{r.step}</td>
                <td>{r.agent}</td>
                {!replayed && <td>+{fmtMs(r.atMs)}</td>}
                {!replayed && <td>{fmtMs(r.ms)}</td>}
                <td>
                  {r.inputTokens.toLocaleString('en-US')} / {r.outputTokens.toLocaleString('en-US')}
                </td>
                <td>{r.retries > 0 ? `${r.retries} (${r.retryNote})` : '0'}</td>
                <td>{r.status === 'error' ? `failed: ${r.error ?? ''}` : r.cached ? 'ok (cached)' : 'ok'}</td>
              </tr>
              {r.returned && (
                <tr class="returned">
                  <td colSpan={replayed ? 6 : 8}>
                    <details>
                      <summary>What the model returned in call {r.id}</summary>
                      <pre>{r.returned}</pre>
                    </details>
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      {replayed && <p class="muted small">These are the model’s recorded answers and token counts. Times are left out: a replay reads them from a file.</p>}
      <p class="muted small">Steps: {Object.entries(run.steps).map(([id, s]) => `${id} ${s.status}`).join(' · ')}</p>
    </details>
  );
}
