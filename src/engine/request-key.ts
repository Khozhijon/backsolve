import type { EngineRequest } from './types';

/**
 * Stable key for a request: agent + system + contents + schema + tools.
 * Used to look up recorded (golden) responses in replay mode.
 * FNV-1a 64-bit over canonical JSON; synchronous on purpose.
 */
export function requestKey(req: EngineRequest): string {
  const canonical = canonicalJson({
    agent: req.agent,
    system: req.system,
    contents: req.contents,
    responseSchema: req.responseSchema ?? null,
    tools: req.tools ?? null,
    toolMode: req.toolMode ?? null,
  });
  return `${req.agent}-${fnv1a64(canonical)}`;
}

export function canonicalJson(value: unknown): string {
  // Calculator results go back to the model, and `**` can differ in the last bit between JavaScript engines:
  // 12 significant digits keep a recording made in one browser replayable in another.
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(Number(value.toPrecision(12)));
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function fnv1a64(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const bytes = new TextEncoder().encode(input);
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}
