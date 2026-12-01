import { describe, expect, it } from 'vitest';
import type { RunEvent } from '../src/orchestrator/runner';
import type { Finding } from '../src/schema/finding';
import { fmtImplied, fmtMoney, fmtMs, fmtPages, fmtRatio, plural } from '../src/ui/format';
import { initialRunState, reduceRun } from '../src/ui/RunView';

describe('formatting', () => {
  it('formats money, ratios, implied values, pages and durations', () => {
    expect(fmtMoney(2_100_000)).toBe('$2.1M');
    expect(fmtMoney(142_000)).toBe('$142K');
    expect(fmtMoney(1150)).toBe('$1,150');
    expect(fmtMoney(-120_000)).toBe('−$120K');
    expect(fmtMoney(1.25e9)).toBe('$1.25B');
    expect(fmtRatio(0.0633)).toBe('6.3%');
    expect(fmtImplied({ unit: 'months' }, 9.047)).toBe('9 mo');
    expect(fmtImplied({ unit: 'multiple' }, 2.94)).toBe('2.9×');
    expect(fmtImplied({ unit: 'count' }, 214000)).toBe('214,000');
    expect(fmtPages([10, 8, 8])).toBe('pp. 8, 10');
    expect(fmtPages([9])).toBe('p. 9');
    expect(fmtMs(1500)).toBe('1.5 s');
    expect(fmtMs(75_000)).toBe('1 min 15 s');
    expect(plural(1, 'quote')).toBe('1 quote');
    expect(plural(14, 'quote')).toBe('14 quotes');
  });
});

describe('run view reducer', () => {
  const f = (title: string): Finding => ({ id: '', category: 'growth', severity: 'high', origin: 'auditor', verdict: 'inconsistent', title, explanation: '', claimIds: [], pages: [7], working: [], implied: [], grounded: true });

  it('tracks steps, calls, retries and streamed findings (no duplicates)', () => {
    const events: RunEvent[] = [
      { type: 'run_started', at: 0, steps: [{ id: 'reader', label: 'Reader' }, { id: 'auditor', label: 'Auditor' }] },
      { type: 'step', at: 1, id: 'reader', status: 'running' },
      { type: 'retry', at: 2, step: 'reader', record: { attempt: 0, kind: 'rate_limit', waitMs: 3000, message: '429' } },
      { type: 'call', at: 3, record: { id: 1, step: 'reader', agent: 'reader', model: 'm', startedAt: 0, endedAt: 3, inputTokens: 100, outputTokens: 20, retries: [], cached: false, status: 'ok' } },
      { type: 'step', at: 4, id: 'reader', status: 'done', summary: '41 claims' },
      { type: 'partial', at: 5, step: 'auditor', payload: { kind: 'finding', finding: f('Growth') } },
      { type: 'partial', at: 6, step: 'merge', payload: { kind: 'finding', finding: f('Growth') } },
      { type: 'partial', at: 7, step: 'auditor', payload: { kind: 'auditor_tool', name: 'growth_rate' } },
    ];
    const s = events.reduce(reduceRun, initialRunState('d.pdf', 12, 'Mock', 0));
    expect(s.steps).toEqual([
      { id: 'reader', label: 'Reader', status: 'done', summary: '41 claims' },
      { id: 'auditor', label: 'Auditor', status: 'queued' },
    ]);
    expect(s).toMatchObject({ calls: 1, inputTokens: 100, outputTokens: 20, retries: 1, waitingMs: 3000 });
    expect(s.findings.map((x) => x.title)).toEqual(['Growth']);
  });
});
