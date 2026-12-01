import type { RunEvent, StepStatus } from '../orchestrator/runner';
import type { Finding } from '../schema/finding';
import { fmtMs, fmtPages } from './format';

export interface RunState {
  deckName: string;
  pages: number;
  engineLabel: string;
  startedAt: number;
  steps: { id: string; label: string; status: StepStatus; summary?: string; error?: string }[];
  calls: number;
  inputTokens: number;
  outputTokens: number;
  retries: number;
  waitingMs: number;
  findings: Finding[];
}

export function initialRunState(deckName: string, pages: number, engineLabel: string, now: number): RunState {
  return { deckName, pages, engineLabel, startedAt: now, steps: [], calls: 0, inputTokens: 0, outputTokens: 0, retries: 0, waitingMs: 0, findings: [] };
}

/** Pure reducer from runner events to what the run view shows (unit-tested). */
export function reduceRun(s: RunState, e: RunEvent): RunState {
  switch (e.type) {
    case 'run_started':
      return { ...s, steps: e.steps.map((x) => ({ ...x, status: 'queued' as const })) };
    case 'step':
      return {
        ...s,
        steps: s.steps.map((x) =>
          x.id === e.id ? { ...x, status: e.status, ...(e.summary ? { summary: e.summary } : {}), ...(e.error ? { error: e.error } : {}) } : x,
        ),
      };
    case 'call':
      return { ...s, calls: s.calls + 1, inputTokens: s.inputTokens + e.record.inputTokens, outputTokens: s.outputTokens + e.record.outputTokens };
    case 'retry':
      return { ...s, retries: s.retries + 1, waitingMs: s.waitingMs + e.record.waitMs };
    case 'partial': {
      const p = e.payload as { kind?: string; finding?: Finding };
      if (p.kind !== 'finding' || !p.finding) return s;
      const f = p.finding;
      const key = (x: Finding) => `${x.origin}|${x.title}|${x.pages.join(',')}`;
      if (s.findings.some((x) => key(x) === key(f))) return s;
      return { ...s, findings: [...s.findings, f] };
    }
    case 'run_finished':
      return s;
  }
}

const ICON: Record<StepStatus, string> = { queued: '○', running: '◐', done: '●', failed: '✕', skipped: '–', cancelled: '■' };

export function RunView({ state, now, pacingMs = 0, onStop }: { state: RunState; now: number; pacingMs?: number; onStop: () => void }) {
  return (
    <section class="run" aria-live="polite">
      <div class="run-head">
        <div>
          <h2>Auditing {state.deckName}</h2>
          <p class="muted">
            {state.pages} slides · {state.engineLabel} · {fmtMs(now - state.startedAt)}
          </p>
        </div>
        <button type="button" class="btn ghost" onClick={onStop}>
          Stop
        </button>
      </div>
      <ol class="steps">
        {state.steps.map((s) => (
          <li key={s.id} class={`step ${s.status}`}>
            <span class="icon" aria-hidden="true">
              {ICON[s.status]}
            </span>
            <span class="label">{s.label}</span>
            <span class="muted small">{s.error ?? s.summary ?? (s.status === 'queued' ? 'waiting' : s.status === 'running' ? 'working…' : '')}</span>
          </li>
        ))}
      </ol>
      <p class="muted small">
        {state.calls} model calls · {(state.inputTokens + state.outputTokens).toLocaleString('en-US')} tokens
        {state.retries > 0 ? ` · ${state.retries} retries (waited ${fmtMs(state.waitingMs)} for the free-tier limit)` : ''}
      </p>
      {pacingMs > 500 && <p class="note small">Pacing calls to stay under the free-tier limit: next call in {fmtMs(pacingMs)}.</p>}
      {state.findings.length > 0 && (
        <div class="early">
          <h3>Found so far</h3>
          <ul>
            {state.findings.map((f, i) => (
              <li key={i}>
                <span class={`sev ${f.severity}`}>{f.severity}</span> {f.title} <span class="muted small">{fmtPages(f.pages)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
