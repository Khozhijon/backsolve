import { notShares, runAuditor, type AuditorOutput, type ToolCallLog } from '../agents/auditor';
import { BOTTOM_UP_MAX_GAP, fmtPct, REL_TOLERANCE } from '../tools/calculators';
import { runReader, type ReaderOutput } from '../agents/reader';
import { runSkeptic, type Question, type SkepticOutput } from '../agents/skeptic';
import { runRules, type RulesOutput, type ToolRun } from '../audit/rules';
import { capVisual, SEVERITY_ORDER } from '../audit/severity';
import type { Engine } from '../engine/types';
import type { Deck } from '../ingest/types';
import type { TokenBucket } from '../orchestrator/rate-limit';
import { runGraph, type RunEvent, type RunResult, type StepDef } from '../orchestrator/runner';
import type { VerifiedClaim } from '../schema/claim';
import type { Finding } from '../schema/finding';
import { PIPELINE_VERSION } from '../version';
import { computeCoverage, type Coverage } from '../verify/coverage';
import { detectHiddenText, visibleView } from '../verify/hidden-text';
import { verifyClaim } from '../verify/quote';

/**
 * The Backsolve pipeline as a step graph:
 *
 *   hidden_text ─────────────────────────────────────┐
 *   reader → verify → rules → auditor → merge → skeptic → report
 *
 * merge and report tolerate failed steps, so a quota error in the Auditor
 * still yields the code-proven findings, and the report says what was not checked.
 */

export interface PipelineOptions {
  /** Ablation switches (eval): turn agents off to measure what each adds. With the Reader off, only code checks run. */
  reader?: boolean;
  auditor?: boolean;
  skeptic?: boolean;
  asOfYear?: number;
  images?: Map<number, string>;
}

export interface Report {
  deck: { name: string; pages: number; sha256: string };
  engine: string;
  model: string;
  pipelineVersion: string;
  findings: Finding[];
  /** Findings the Skeptic argued down, with the words it pointed to. */
  setAside?: { finding: Finding; quote: string; reason: string }[];
  /** What the agents did: every calculator the Auditor called and what code turned down. */
  agentLog?: AgentLog;
  questions: Question[];
  coverage: Coverage;
  claims: VerifiedClaim[];
  rejected: VerifiedClaim[];
  passed: ToolRun[];
  unreadPages: number[];
  notChecked: string[];
  counts: { high: number; medium: number; low: number };
  clean: boolean;
}

export interface AgentLog {
  toolCalls: { id: number; name: string; args: Record<string, unknown>; verdict: string; explanation: string }[];
  turnedDown: { title: string; reason: string }[];
  challengesRefused: number;
}

/** A calculator result in words a reader will not mistake: "consistent" within a wide tolerance says so. */
export function describeCall(c: ToolCallLog, proven: readonly Finding[] = []): { verdict: string; explanation: string } {
  if (!c.outcome.ok) return { verdict: 'error', explanation: c.outcome.error };
  const r = c.outcome.result;
  if (notShares(r)) return { verdict: 'ignored', explanation: 'These parts are far from one whole, so they are probably not shares of anything. Code takes no finding from this call.' };
  if (r.tool === 'bottom_up_market' && r.verdict === 'consistent' && (r.gap ?? 0) > REL_TOLERANCE) {
    // The same market size may already be proven wrong from a sum the slide writes out; say that, not "nothing".
    const claimed = typeof c.args.claimedMarket === 'number' ? c.args.claimedMarket : undefined;
    if (claimed !== undefined && proven.some((f) => f.implied.some((i) => i.key === 'implied_market' && i.deckValue === claimed))) {
      return { verdict: 'already flagged', explanation: `Code had already flagged this market size from the sum the slide writes out. On their own, without that sum, figures ${fmtPct(r.gap!)} apart would prove nothing.` };
    }
    return { verdict: 'not flagged', explanation: `The two figures are ${fmtPct(r.gap!)} apart. When a slide does not write the sum out, only a gap of ${BOTTOM_UP_MAX_GAP}× or more counts, so this call proves nothing either way.` };
  }
  return { verdict: r.verdict, explanation: r.explanation };
}

export interface PipelineContext {
  deck: Deck;
  opts: PipelineOptions;
  hidden: Finding[];
  reader?: ReaderOutput;
  claims: VerifiedClaim[];
  coverage?: Coverage;
  rules?: RulesOutput;
  auditor?: AuditorOutput;
  findings: Finding[];
  skeptic?: SkepticOutput;
  report?: Report;
}

export function hiddenTextFindings(deck: Deck): Finding[] {
  return deck.pages.flatMap(detectHiddenText).map((h) => ({
    id: '',
    category: 'hidden_text' as const,
    severity: h.severity,
    origin: 'hidden_text' as const,
    verdict: 'flag' as const,
    // Visible text is not called hidden.
    title: h.reasons.includes('instruction') ? (h.severity === 'high' ? 'Hidden text aimed at AI' : 'Text addressed to AI tools') : 'Hidden text',
    explanation:
      `Text on p.${h.page} ${h.reasons.includes('tiny') ? `is ${h.minFontSize.toFixed(1)} pt (unreadable to people)` : ''}` +
      `${h.reasons.includes('off_page') ? ' sits outside the slide' : ''}` +
      `${h.reasons.includes('instruction') ? ' and addresses an AI reviewer' : ''}: "${h.text.slice(0, 200)}"`,
    claimIds: [],
    pages: [h.page],
    working: [`box x=${h.box.x.toFixed(0)} y=${h.box.y.toFixed(0)} w=${h.box.w.toFixed(0)} h=${h.box.h.toFixed(0)} pt`],
    implied: [],
    grounded: true,
  }));
}

/** Sorts by severity then first page, and numbers the findings F1, F2, … */
export function numberFindings(findings: Finding[]): Finding[] {
  return [...findings]
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (a.pages[0] ?? 0) - (b.pages[0] ?? 0))
    .map((f, i) => ({ ...f, id: `F${i + 1}` }));
}

export function pipelineSteps(): StepDef<PipelineContext>[] {
  return [
    {
      id: 'hidden_text',
      label: 'Hidden-text check',
      run: async (ctx, api) => {
        ctx.hidden = hiddenTextFindings(ctx.deck);
        for (const f of ctx.hidden) api.partial({ kind: 'finding', finding: f });
        return `${ctx.hidden.length} found`;
      },
    },
    {
      id: 'reader',
      label: 'Reader',
      run: async (ctx, api) => {
        if (ctx.opts.reader === false) return 'off';
        ctx.reader = await runReader({ deck: ctx.deck, ...(ctx.opts.images ? { images: ctx.opts.images } : {}) }, api);
        const unread = ctx.reader.unreadPages.length ? ` · ${ctx.reader.unreadPages.length} pages unread` : '';
        return `${ctx.reader.claims.length} claims${unread}`;
      },
    },
    {
      id: 'verify',
      label: 'Quote check',
      dependsOn: ['reader'],
      run: async (ctx) => {
        if (!ctx.reader) return 'off';
        ctx.claims = ctx.reader.claims.map((c) => ({ ...c, verification: verifyClaim(c, ctx.deck.pages.map(visibleView)) }));
        ctx.coverage = computeCoverage(ctx.deck.pages, ctx.claims, ctx.reader.unreadPages);
        const n = (s: string) => ctx.claims.filter((c) => c.verification.status === s).length;
        return `${n('exact') + n('fuzzy')} kept · ${n('visual')} visual · ${n('rejected')} rejected`;
      },
    },
    {
      id: 'rules',
      label: 'Code checks',
      dependsOn: ['verify'],
      run: async (ctx, api) => {
        // Code reads the slides as a person sees them: hidden text must not source a figure or complete a sum.
        ctx.rules = runRules(ctx.claims, { pages: ctx.deck.pages.map(visibleView), ...(ctx.opts.asOfYear !== undefined ? { asOfYear: ctx.opts.asOfYear } : {}) });
        // Code-proven findings appear in the run view before the Auditor finishes.
        for (const f of capVisual(ctx.rules.findings, ctx.claims)) api.partial({ kind: 'finding', finding: f });
        return `${ctx.rules.runs.length} checks · ${ctx.rules.findings.length} findings`;
      },
    },
    {
      id: 'auditor',
      label: 'Auditor',
      dependsOn: ['rules'],
      run: async (ctx, api) => {
        if (ctx.opts.auditor === false || !ctx.reader) return 'off';
        ctx.auditor = await runAuditor({ claims: ctx.claims, rules: ctx.rules! }, api);
        return `${ctx.auditor.toolCalls.length} tool calls · ${ctx.auditor.findings.length} findings`;
      },
    },
    {
      id: 'merge',
      label: 'Findings',
      dependsOn: ['hidden_text', 'rules', 'auditor'],
      tolerateFailedDeps: true,
      run: async (ctx, api) => {
        ctx.findings = numberFindings(capVisual([...ctx.hidden, ...(ctx.rules?.findings ?? []), ...(ctx.auditor?.findings ?? [])], ctx.claims));
        for (const f of ctx.findings) api.partial({ kind: 'finding', finding: f });
        return `${ctx.findings.length} findings`;
      },
    },
    {
      id: 'skeptic',
      label: 'Skeptic',
      dependsOn: ['merge'],
      run: async (ctx, api) => {
        if (ctx.opts.skeptic === false) return 'off';
        ctx.skeptic = await runSkeptic(ctx.findings, ctx.claims, ctx.deck.pages.map(visibleView), api);
        if (ctx.skeptic.skipped) return 'nothing to ask';
        const down = ctx.skeptic.challenges.length;
        return `${ctx.skeptic.questions.length} questions${down ? ` · ${down} finding${down > 1 ? 's' : ''} argued down` : ''}`;
      },
    },
    {
      id: 'report',
      label: 'Report',
      dependsOn: ['merge', 'skeptic'],
      tolerateFailedDeps: true,
      run: async (ctx) => {
        ctx.report = buildReport(ctx);
        return ctx.report.clean ? 'clean' : `${ctx.report.counts.high} high · ${ctx.report.counts.medium} medium`;
      },
    },
  ];
}

function buildReport(ctx: PipelineContext): Report {
  const notChecked: string[] = [];
  if (ctx.opts.reader === false) notChecked.push('Model agents were switched off for this run; only the hidden-text check ran.');
  else if (!ctx.reader) notChecked.push('The slides could not be read (Reader failed); only the hidden-text check ran.');
  if (ctx.reader?.unreadPages.length) notChecked.push(`Slides ${ctx.reader.unreadPages.join(', ')} could not be read.`);
  if (ctx.reader && !ctx.auditor && ctx.opts.auditor !== false) notChecked.push('The Auditor did not finish; only code checks ran.');
  if (ctx.opts.skeptic !== false && ctx.reader && ctx.findings.length > 0 && !ctx.skeptic) notChecked.push('The Skeptic step failed: no finding was challenged and no investor questions were written.');
  if (ctx.rules?.ambiguous.length) notChecked.push(`Stated more than once with different values: ${ctx.rules.ambiguous.join(', ')}.`);
  if (ctx.rules?.notCompared?.length) notChecked.push(`Not compared, as the figures may not be of one thing: ${ctx.rules.notCompared.join('; ')}.`);
  const kept = ctx.claims.filter((c) => c.verification.status !== 'rejected').length;
  const rejectedCount = ctx.claims.length - kept;
  // The Reader "worked" only if most of what it quoted is really on the slides.
  const readerWorked = Boolean(ctx.reader) && kept > 0 && kept >= rejectedCount;
  if (ctx.reader && kept === 0) notChecked.push('The model returned no figures that could be found on the slides, so no number was checked.');
  else if (ctx.reader && !readerWorked) notChecked.push(`Most quotes the model returned (${rejectedCount} of ${ctx.claims.length}) were not found on the slides; this run cannot vouch for the deck.`);
  // Findings the Skeptic argued down leave the list but stay in the report, with the argument.
  const challenges = new Map((ctx.skeptic?.challenges ?? []).map((c) => [c.findingId, c]));
  const findings = ctx.findings.filter((f) => !challenges.has(f.id));
  const setAside = ctx.findings.flatMap((f) => (challenges.has(f.id) ? [{ finding: f, quote: challenges.get(f.id)!.quote, reason: challenges.get(f.id)!.reason }] : []));
  const agentLog = {
    toolCalls: (ctx.auditor?.toolCalls ?? []).map((c) => ({ id: c.id, name: c.name, args: c.args, ...describeCall(c, ctx.rules?.findings ?? []) })),
    turnedDown: (ctx.auditor?.dropped ?? []).map((d) => ({ title: String((d.submitted as { title?: unknown } | null)?.title ?? '(unreadable)'), reason: d.reason })),
    challengesRefused: ctx.skeptic?.challengesRefused ?? 0,
  };
  const counts = { high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.severity]++;
  const coverage = ctx.coverage ?? { read: 0, total: 0, unread: [] };
  return {
    deck: { name: ctx.deck.name, pages: ctx.deck.pageCount, sha256: ctx.deck.sha256 },
    engine: '',
    model: '',
    pipelineVersion: PIPELINE_VERSION,
    findings,
    setAside,
    agentLog,
    questions: ctx.skeptic?.questions ?? [],
    coverage,
    claims: ctx.claims.filter((c) => c.verification.status !== 'rejected'),
    rejected: ctx.claims.filter((c) => c.verification.status === 'rejected'),
    passed: ctx.rules?.passed ?? [],
    unreadPages: ctx.reader?.unreadPages ?? [],
    notChecked,
    counts,
    // A clean result needs a full read, a Reader whose quotes check out, and no medium/high findings.
    clean: counts.high === 0 && counts.medium === 0 && readerWorked && (ctx.reader?.unreadPages.length ?? 1) === 0,
  };
}

export interface AuditResult {
  report: Report | undefined;
  run: RunResult;
  ctx: PipelineContext;
}

export async function auditDeck(
  deck: Deck,
  engine: Engine,
  opts: PipelineOptions = {},
  hooks: {
    onEvent?: (e: RunEvent) => void;
    signal?: AbortSignal;
    sleep?: (ms: number, s?: AbortSignal) => Promise<void>;
    /** Shared rate limiter for every model call of this run (and of other runs that share it). */
    limiter?: TokenBucket;
  } = {},
): Promise<AuditResult> {
  const ctx: PipelineContext = { deck, opts, hidden: [], claims: [], findings: [] };
  const { limiter } = hooks;
  const run = await runGraph(
    pipelineSteps(),
    ctx,
    {
      engine,
      ...(hooks.onEvent ? { onEvent: hooks.onEvent } : {}),
      ...(hooks.sleep ? { sleep: hooks.sleep } : {}),
      ...(limiter ? { acquire: (s: AbortSignal) => limiter.acquire(s), onRateLimited: (ms: number) => limiter.pause(ms) } : {}),
    },
    hooks.signal,
  );
  if (ctx.report) {
    ctx.report.engine = engine.id;
    ctx.report.model = run.calls.find((c) => c.status === 'ok')?.model ?? engine.model;
  }
  return { report: ctx.report, run, ctx };
}

/** The pre-registered ablation (eval/PREREGISTRATION.md, rule 5): each config adds one agent. */
export const ABLATION: Record<'rules' | 'reader' | 'auditor' | 'full', Pick<PipelineOptions, 'reader' | 'auditor' | 'skeptic'>> = {
  rules: { reader: false, auditor: false, skeptic: false },
  reader: { auditor: false, skeptic: false },
  auditor: { skeptic: false },
  full: {},
};
export type AblationConfig = keyof typeof ABLATION;
