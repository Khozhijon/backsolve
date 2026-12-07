import type { RunEvent, StepStatus } from '../orchestrator/runner';
import type { Finding } from '../schema/finding';
import { fmtMs, fmtPages, plural } from './format';
import { SEVERITY_WORD } from './summary';

export interface RunState {
  deckName: string;
  pages: number;
  engineLabel: string;
  startedAt: number;
  steps: { id: string; label: string; status: StepStatus; summary?: string; error?: string }[];
  calls: number;
  callsByAgent: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
  retries: number;
  waitingMs: number;
  findings: Finding[];
}

export function initialRunState(deckName: string, pages: number, engineLabel: string, now: number): RunState {
  return { deckName, pages, engineLabel, startedAt: now, steps: [], calls: 0, callsByAgent: {}, inputTokens: 0, outputTokens: 0, retries: 0, waitingMs: 0, findings: [] };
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
      return {
        ...s,
        calls: s.calls + 1,
        callsByAgent: { ...s.callsByAgent, [e.record.agent]: (s.callsByAgent[e.record.agent] ?? 0) + 1 },
        inputTokens: s.inputTokens + e.record.inputTokens,
        outputTokens: s.outputTokens + e.record.outputTokens,
      };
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

/** The four workers a person can follow; each covers one or more pipeline steps. */
export const STAGES = [
  { name: 'Reader', kind: 'AI agent', does: 'Lists the numbers it finds, each with the exact words it came from', steps: ['reader'], agent: 'reader' },
  { name: 'Checker', kind: 'Code', does: 'Confirms each quote is on its slide, then redoes the math', steps: ['hidden_text', 'verify', 'rules'], agent: '' },
  { name: 'Auditor', kind: 'AI agent', does: 'Looks for what the checks missed, using the calculators', steps: ['auditor'], agent: 'auditor' },
  { name: 'Skeptic', kind: 'AI agent', does: 'Argues against the model’s findings, then writes the questions', steps: ['merge', 'skeptic', 'report'], agent: 'skeptic' },
];

/** One status for a stage: a failure or work in progress wins; "done" only when nothing is still queued. */
export function stageStatus(statuses: StepStatus[]): StepStatus {
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('cancelled')) return 'cancelled';
  if (statuses.includes('running')) return 'running';
  if (statuses.length === 0 || statuses.every((x) => x === 'queued')) return 'queued';
  if (statuses.includes('queued')) return 'running';
  return statuses.every((x) => x === 'skipped') ? 'skipped' : 'done';
}

const WORD: Record<StepStatus, string> = { queued: 'Waiting', running: 'Working', done: 'Done', failed: 'Failed', skipped: 'Skipped', cancelled: 'Stopped' };

export function RunView({ state, now, pacingMs = 0, onStop }: { state: RunState; now: number; pacingMs?: number; onStop: () => void }) {
  return (
    <section class="run" aria-live="polite">
      <div class="run-head">
        <div>
          <h2>Auditing {state.deckName}</h2>
          <p class="muted">
            {state.pages} slides · {state.engineLabel} · {fmtMs(Math.max(0, now - state.startedAt))}
          </p>
        </div>
        <button type="button" class="btn ghost" onClick={onStop}>
          Stop
        </button>
      </div>

      <ol class="stages">
        {STAGES.map((stage) => {
          const steps = state.steps.filter((x) => stage.steps.includes(x.id));
          const status = stageStatus(steps.map((x) => x.status));
          const calls = stage.agent ? (state.callsByAgent[stage.agent] ?? 0) : 0;
          return (
            <li key={stage.name} class={`stage ${status}`}>
              <div class="stage-head">
                <strong>{stage.name}</strong>
                <span class={`kind ${stage.agent ? 'ai' : 'code'}`}>{stage.kind}</span>
              </div>
              <p class="stage-does">{stage.does}</p>
              <ul>
                {steps
                  .filter((x) => x.error ?? x.summary)
                  .map((x) => (
                    <li key={x.id} class={x.status === 'failed' ? 'bad' : ''}>
                      <span class="muted">{x.label}:</span> {x.error ?? x.summary}
                    </li>
                  ))}
              </ul>
              <p class="stage-status">
                <span class="dot" aria-hidden="true" />
                {WORD[status]}
                {calls > 0 ? ` · ${plural(calls, 'model call')}` : ''}
              </p>
            </li>
          );
        })}
      </ol>

      <p class="muted small">
        {state.calls} model calls · {(state.inputTokens + state.outputTokens).toLocaleString('en-US')} tokens
        {state.retries > 0 ? ` · ${state.retries} retries (waited ${fmtMs(state.waitingMs)} for the free-tier limit)` : ''}
      </p>
      {pacingMs > 500 && <p class="note small">Pacing calls to stay under the free-tier limit: next call in {fmtMs(pacingMs)}.</p>}
      {state.findings.length > 0 && (
        <div class="early">
          <h3>
            Found so far <span class="muted">({state.findings.length})</span>
          </h3>
          <ul>
            {state.findings.map((f, i) => (
              <li key={i}>
                <span class={`sev ${f.severity}`}>{SEVERITY_WORD[f.severity]}</span> {f.title} <span class="muted small">{fmtPages(f.pages)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
