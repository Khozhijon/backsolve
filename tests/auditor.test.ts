import { describe, expect, it } from 'vitest';
import { AUDITOR_MAX_ROUNDS, auditorDataBlock, runAuditor, type AuditorOutput } from '../src/agents/auditor';
import { runRules } from '../src/audit/rules';
import { MockEngine, type MockReply } from '../src/engine/mock';
import { runGraph } from '../src/orchestrator/runner';
import { ClaimSchema, type Claim, type VerifiedClaim } from '../src/schema/claim';

const vc = (id: string, page: number, quote: string, metric: string, value: number | null, unit: Claim['unit'], over: Partial<Claim> = {}): VerifiedClaim => ({
  ...ClaimSchema.parse({ id, page, quote, statement: quote, kind: 'other', metric, value, unit, period: null, source: null, from: 'text', ...over }),
  verification: { status: 'exact', page },
});

// A slice of the platewren dev deck, as verified claims.
const claims: VerifiedClaim[] = [
  vc('p1-c1', 1, '$2.1M ARR', 'arr', 2.1e6, 'usd'),
  vc('p2-c1', 2, 'lose an average of $18,400 a year', 'loss_per_restaurant', 18_400, 'usd'),
  vc('p4-c1', 4, '214,000 independent restaurants', 'restaurant_count', 214_000, 'count'),
  vc('p4-c2', 4, '$2,220 annual ARPU', 'arpu_annual', 2220, 'usd'),
  vc('p4-c3', 4, '= $575M', 'sam', 575e6, 'usd'),
  vc('p7-c1', 7, '$118K', 'mrr', 118e3, 'usd', { period: 'Jul 2026' }),
  vc('p7-c2', 7, 'MRR $142K', 'mrr', 142e3, 'usd', { period: 'Oct 2026' }),
  vc('p7-c3', 7, '25% month-over-month growth', 'growth_mom', 25, 'percent'),
  vc('p10-c1', 10, 'Cash on hand (Oct 31, 2026): $1.9M', 'cash', 1.9e6, 'usd'),
  vc('p10-c2', 10, 'Net burn: $210K / month', 'burn_monthly', 210e3, 'usd'),
  vc('p10-c3', 10, 'Runway: 14 months', 'runway_months', 14, 'months'),
];

const call = (name: string, args: Record<string, unknown>) => ({ name, args });
const submit = (findings: unknown[]): MockReply => ({ functionCalls: [call('submit_findings', { findings })] });

async function audit(replies: MockReply[]) {
  const rules = runRules(claims, { asOfYear: 2026 });
  const engine = MockEngine.scripted(replies);
  let out: AuditorOutput | undefined;
  const result = await runGraph([{ id: 'auditor', label: 'Auditor', run: async (_c, api) => void (out = await runAuditor({ claims, rules }, api)) }], {}, { engine, sleep: async () => {} });
  return { out: out!, engine, rules, result };
}

const growthCall = call('growth_rate', { start: 118e3, end: 142e3, periods: 3, periodUnit: 'month', claimedRate: 0.25 });
const bottomUpCall = call('bottom_up_market', { customers: 214_000, price: 2220, perYear: 1, claimedMarket: 575e6, explicitProduct: true });

describe('rules pass on this slice', () => {
  it('uses the latest MRR of a dated series for ARR vs MRR × 12', () => {
    const rules = runRules(claims, { asOfYear: 2026 });
    expect(rules.ambiguous).not.toContain('mrr');
    const rev = rules.findings.find((f) => f.tool === 'revenue_math');
    expect(rev?.claimIds).toEqual(['p1-c1', 'p7-c2']);
  });
});

describe('runAuditor', () => {
  it('runs tools, then keeps grounded tool-proven findings as HIGH and judgement calls lower', async () => {
    const { out, engine } = await audit([
      { functionCalls: [growthCall, bottomUpCall] },
      submit([
        { category: 'growth', title: 'MoM growth does not match the MRR series', explanation: 'x', claim_ids: ['p7-c1', 'p7-c2', 'p7-c3'], tool_call_id: 0, verdict: 'inconsistent' },
        { category: 'bottom_up_market', title: 'SAM multiplication is off', explanation: 'x', claim_ids: ['p4-c1', 'p4-c2', 'p4-c3'], tool_call_id: 1, verdict: 'inconsistent' },
        { category: 'unsourced', title: 'Loss statistic has no source', explanation: 'No source on p.2', claim_ids: ['p2-c1'], tool_call_id: null, verdict: 'flag' },
      ]),
    ]);
    expect(out.submitted).toBe(true);
    expect(out.rounds).toBe(2);
    expect(out.findings.map((f) => [f.category, f.severity, f.grounded])).toEqual([
      ['growth', 'high', true],
      ['bottom_up_market', 'high', true],
      ['unsourced', 'low', false],
    ]);
    // Working and explanation come from the tool, not the model.
    expect(out.findings[0]!.explanation).toMatch(/6\.4%/);
    expect(out.findings[1]!.working[0]).toMatch(/475/);
    // The second request carried the tool results back.
    const back = engine.calls[1]!.contents.at(-1)!;
    expect(back.parts.map((p) => p.kind)).toEqual(['functionResponse', 'functionResponse']);
  });

  it('lets the tool overrule the model and guards claim ids', async () => {
    const { out } = await audit([
      { functionCalls: [call('runway', { cash: 1.9e6, monthlyNetBurn: 210e3, claimedMonths: 9 })] },
      submit([
        { category: 'runway', title: 'Runway wrong', explanation: 'x', claim_ids: ['p10-c1'], tool_call_id: 0, verdict: 'inconsistent' },
        { category: 'growth', title: 'Made-up claim', explanation: 'x', claim_ids: ['p99-c1'], tool_call_id: null, verdict: 'flag' },
        { category: 'growth', title: 'Bad call id', explanation: 'x', claim_ids: ['p7-c3'], tool_call_id: 7, verdict: 'inconsistent' },
        { category: 'nonsense', title: 'x' },
      ]),
    ]);
    expect(out.findings).toEqual([]);
    expect(out.dropped.map((d) => d.reason).sort()).toEqual(['invalid', 'tool_says_consistent', 'unknown_claim', 'unknown_tool_call']);
  });

  it('marks a finding ungrounded (MEDIUM) when a tool input is not a deck figure', async () => {
    const { out } = await audit([
      { functionCalls: [call('growth_rate', { start: 100e3, end: 142e3, periods: 3, periodUnit: 'month', claimedRate: 0.25 })] },
      submit([{ category: 'growth', title: 'Growth', explanation: 'x', claim_ids: ['p7-c2', 'p7-c3'], tool_call_id: 0, verdict: 'inconsistent' }]),
    ]);
    expect(out.findings[0]).toMatchObject({ grounded: false, severity: 'medium' });
  });

  it('drops a numeric finding the model worked out without a calculator', async () => {
    // Seen live: "$89 + $96 = $185" submitted as an arithmetic finding with no tool behind it.
    const { out } = await audit([submit([{ category: 'arithmetic', title: 'Blended ARPU arithmetic', explanation: 'x', claim_ids: ['p4-c2'], tool_call_id: null, verdict: 'flag' }])]);
    expect(out.findings).toEqual([]);
    expect(out.dropped.map((d) => d.reason)).toEqual(['no_tool']);
  });

  it('drops a finding the rules pass already made', async () => {
    const { out, rules } = await audit([
      { functionCalls: [call('runway', { cash: 1.9e6, monthlyNetBurn: 210e3, claimedMonths: 14 })] },
      submit([{ category: 'runway', title: 'Runway', explanation: 'x', claim_ids: ['p10-c3'], tool_call_id: 0, verdict: 'inconsistent' }]),
    ]);
    expect(rules.findings.some((f) => f.category === 'runway')).toBe(true);
    expect(out.findings).toEqual([]);
    expect(out.dropped[0]?.reason).toBe('duplicate');
  });

  it('drops a repeat of a code finding even when the model renames the category', async () => {
    const { out, rules } = await audit([submit([{ category: 'arithmetic', title: 'Runway again', explanation: 'x', claim_ids: ['p10-c1', 'p10-c3'], tool_call_id: null, verdict: 'flag' }])]);
    const runway = rules.findings.find((f) => f.category === 'runway');
    expect(runway?.claimIds).toEqual(expect.arrayContaining(['p10-c1', 'p10-c3']));
    expect(out.findings).toEqual([]);
    expect(out.dropped[0]?.reason).toBe('duplicate');
  });

  it('sends tool errors back to the model and continues', async () => {
    const { out, engine } = await audit([
      { functionCalls: [call('growth_rate', { start: 'lots' }), call('no_such_tool', {})] },
      submit([]),
    ]);
    const back = engine.calls[1]!.contents.at(-1)!.parts as Array<{ response?: { error?: string } }>;
    expect(back[0]?.response?.error).toMatch(/Invalid arguments/);
    expect(back[1]?.response?.error).toMatch(/Unknown tool/);
    expect(out).toMatchObject({ submitted: true, findings: [] });
  });

  it('nudges once when the model answers in text, then gives up cleanly', async () => {
    const { out, engine } = await audit([{ text: 'Looks fine to me.' }, { text: 'Still fine.' }]);
    expect(engine.calls[1]!.toolMode).toBe('any');
    expect(out).toMatchObject({ submitted: false, findings: [] });
  });

  it('forces submit_findings on the last round', async () => {
    const loops: MockReply[] = Array.from({ length: AUDITOR_MAX_ROUNDS - 1 }, () => ({ functionCalls: [growthCall] }));
    const { out, engine } = await audit([...loops, submit([])]);
    const last = engine.calls.at(-1)!;
    expect(last.tools?.map((t) => t.name)).toEqual(['submit_findings']);
    expect(last.toolMode).toBe('any');
    expect(out.rounds).toBe(AUDITOR_MAX_ROUNDS);
  });

  it('keeps deck quotes inside the delimited data block, not the system instruction', () => {
    const block = auditorDataBlock({ claims, rules: runRules(claims, { asOfYear: 2026 }) });
    expect(block.startsWith('<deck_claims>')).toBe(true);
    expect(block).toContain('"p7-c3"');
    expect(block).toContain('ambiguous_metrics');
  });
});
