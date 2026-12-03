import type { EngineErrorKind } from '../engine/types';
import type { RunResult } from '../orchestrator/runner';

/**
 * Failures of the service or of the run, not of the pipeline or the model's answer. A report built after one of
 * these is incomplete for reasons that a later attempt does not have, so the eval runner must not save it as a result.
 * A refused or unusable answer (`bad_request`, `safety`) is a genuine outcome and is not listed.
 */
const OUTSIDE: ReadonlySet<EngineErrorKind> = new Set(['quota', 'rate_limit', 'server', 'network', 'timeout', 'auth', 'aborted']);

/** Why a run is incomplete for outside reasons, or undefined if what it produced is the pipeline's own result. */
export function interruption(run: RunResult): string | undefined {
  if (run.status === 'cancelled') return 'cancelled';
  const call = run.calls.find((c) => c.status === 'error' && c.errorKind !== undefined && OUTSIDE.has(c.errorKind));
  return call ? `${call.agent} call failed: ${call.errorKind}` : undefined;
}
