import { describe, expect, it } from 'vitest';
import type { CallRecord } from '../src/orchestrator/runner';
import { traceRows } from '../src/ui/TraceView';

const call = (id: number, startedAt: number, extra: Partial<CallRecord> = {}): CallRecord => ({
  id,
  step: 'reader',
  agent: 'reader',
  model: 'm',
  startedAt,
  endedAt: startedAt + 1200,
  inputTokens: 1000,
  outputTokens: 200,
  retries: [],
  cached: false,
  status: 'ok',
  ...extra,
});

describe('trace rows', () => {
  it('orders calls by start, times them from the first call and summarises retries and errors', () => {
    const rows = traceRows({
      calls: [
        call(2, 5000, {
          step: 'auditor',
          agent: 'auditor',
          retries: [
            { attempt: 1, kind: 'rate_limit', waitMs: 6000, message: '429' },
            { attempt: 2, kind: 'rate_limit', waitMs: 6000, message: '429' },
            { attempt: 3, kind: 'timeout', waitMs: 1000, message: 'slow' },
          ],
        }),
        call(1, 1000),
        call(3, 9000, { status: 'error', errorKind: 'bad_request', errorMessage: 'schema' }),
      ],
    });
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(rows[0]).toMatchObject({ atMs: 0, ms: 1200, retries: 0, retryNote: '' });
    expect(rows[1]).toMatchObject({ atMs: 4000, retries: 3, retryNote: 'rate_limit ×2, timeout' });
    expect(rows[2]).toMatchObject({ status: 'error', error: 'bad_request: schema' });
  });

  it('returns nothing for a run without calls (cache hit or rules-only run)', () => {
    expect(traceRows({ calls: [] })).toEqual([]);
  });
});
