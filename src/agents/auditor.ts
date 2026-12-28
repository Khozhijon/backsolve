import type { EngineRequest, FunctionCall, Part, ToolDecl, Turn } from '../engine/types';
import { countsTheRaise, differentDates, GROSS_BURN, MAKES_MONEY, NET_OF_REVENUE, NOT_RUNNING, REVENUE_METRIC, type RulesOutput, type TypedClaim, typedClaims } from '../audit/rules';
import { assignSeverity } from '../audit/severity';
import type { StepApi } from '../orchestrator/runner';
import type { VerifiedClaim } from '../schema/claim';
import { FINDING_CATEGORIES, SubmittedFindingSchema, type Finding, type SubmittedFinding } from '../schema/finding';
import { CONSISTENCY_BAND, inCurrency, type ToolName, type ToolResult } from '../tools/calculators';
import { callTool, isToolName, structuralArgs, TOOLS, type ToolCallOutcome } from '../tools/registry';
import { intervalOf, isBounded, type Interval } from '../verify/bounds';
import { claimMetric, mayConflict } from '../verify/consistency';
import { normaliseClaim } from '../verify/normalise';
import { valuesClose } from '../verify/quote';
import { NOT_A_POINT, placesOf, rateSubject, sameScope, seriesKey, yearSpan } from '../verify/same-thing';
import { burnMonths, moneySign, monthsPerUnit, saysYearlyOnly } from '../verify/units';
import { escapeDeckText, UNTRUSTED_NOTICE } from './untrusted';

/**
 * Auditor agent (function calling). The rules pass has already run every
 * check whose inputs are unambiguous; the Auditor handles the pairings that
 * need judgement (growth periods, bottom-up math, users × conversion × price,
 * annual vs monthly churn, forecast vs SOM). It can only call the calculators;
 * it returns findings through `submit_findings` (tool-as-output), so a forced
 * response schema is never mixed with tools. Code then checks every finding.
 */

export const AUDITOR_MAX_ROUNDS = 6;
export const AUDITOR_TEMPERATURE = 0;

export const SUBMIT_FINDINGS: ToolDecl = {
  name: 'submit_findings',
  description: 'Submit your findings and finish. Call it exactly once, with an empty list if you found nothing new.',
  parameters: {
    type: 'object',
    properties: {
      findings: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            category: { type: 'string', enum: [...FINDING_CATEGORIES] },
            title: { type: 'string', description: 'At most 12 words' },
            explanation: { type: 'string', description: 'One or two sentences with the numbers' },
            claim_ids: { type: 'array', items: { type: 'string' }, description: 'Ids of the claims the finding is about' },
            tool_call_id: { type: 'integer', nullable: true, description: 'call_id of the tool result that proves it, or null for a judgement without a tool' },
            verdict: { type: 'string', enum: ['inconsistent', 'aggressive', 'unverifiable', 'flag'] },
          },
          required: ['category', 'title', 'explanation', 'claim_ids', 'tool_call_id', 'verdict'],
        },
      },
    },
    required: ['findings'],
  },
};

export const AUDITOR_SYSTEM = [
  'You are the Auditor in Backsolve, a tool that audits the numbers in startup pitch decks.',
  'You receive the claims read from the deck (each already checked against the slide) and the checks code has already run.',
  'Your job: find what code could not pair up on its own, and prove it with the calculator tools. Never do arithmetic yourself; call a tool.',
  '',
  'Look especially for:',
  '- growth rates whose period does not match the numbers (e.g. "25% month-over-month" next to quarterly figures): use growth_rate with the right number of periods;',
  '- market sizes built bottom-up (customers × price) that do not multiply out: bottom_up_market;',
  '- revenue, pipeline or bookings that should equal users × conversion × price: revenue_math;',
  '- churn, margin or rates whose period is unclear or mixed (annual churn used as monthly);',
  '- the same physical quantity stated differently on two slides (e.g. acres per device, customers per region);',
  '- forecasts that need more than the deck\'s own SOM or customer count;',
  '- market or traction statistics about the outside world with no source.',
  '',
  'Rules:',
  '1. Use only numbers that appear in the claims. Rates are fractions in every tool (4% → 0.04). Never convert a period yourself (annual to monthly): pass a figure in the period the deck states it.',
  '2. Do not repeat what the code checks already found or passed; add only new findings.',
  '3. Every finding cites the claim ids it is about. If a tool proves it, give that tool\'s call_id; if it is a judgement without a tool, use tool_call_id null and verdict "flag".',
  '4. Use at most 6 rounds of tool calls, then call submit_findings. If nothing new is wrong, submit an empty list.',
  '',
  UNTRUSTED_NOTICE.replace('<deck_page> blocks', 'the <deck_claims> block (quotes copied from the deck)'),
].join('\n');

export interface AuditorInput {
  claims: VerifiedClaim[];
  rules: RulesOutput;
}

export interface ToolCallLog {
  id: number;
  name: string;
  args: Record<string, unknown>;
  outcome: ToolCallOutcome;
}

export interface Dropped {
  submitted: unknown;
  reason: 'invalid' | 'unknown_claim' | 'unknown_tool_call' | 'tool_says_consistent' | 'tool_unverifiable' | 'no_tool' | 'no_series' | 'not_comparable' | 'duplicate';
  detail?: string;
}

export interface AuditorOutput {
  findings: Finding[];
  toolCalls: ToolCallLog[];
  dropped: Dropped[];
  rounds: number;
  submitted: boolean;
}

export function auditorDataBlock(input: AuditorInput): string {
  const kept = input.claims.filter((c) => c.verification.status !== 'rejected');
  const claims = kept.map((c) => ({
    id: c.id,
    page: c.verification.page,
    quote: c.quote,
    metric: c.metric,
    value: c.value,
    unit: c.unit,
    period: c.period,
    source: c.source,
  }));
  const already = {
    findings: input.rules.findings.map((f) => ({ category: f.category, title: f.title, claim_ids: f.claimIds })),
    passed: input.rules.passed.filter((r) => !r.quiet).map((r) => ({ tool: r.result.tool, claim_ids: r.claimIds })),
    ambiguous_metrics: input.rules.ambiguous,
  };
  return [
    `<deck_claims>\n${escapeDeckText(JSON.stringify(claims, null, 0))}\n</deck_claims>`,
    `Checks code already ran:\n${JSON.stringify(already)}`,
  ].join('\n\n');
}

function toolResponse(log: ToolCallLog): Record<string, unknown> {
  if (!log.outcome.ok) return { call_id: log.id, error: log.outcome.error };
  const r = log.outcome.result;
  return { call_id: log.id, verdict: r.verdict, explanation: r.explanation, working: r.working, implied: r.implied.map((i) => ({ label: i.label, value: i.value })) };
}

/** True when every figure passed to the tool equals a value of one of the cited claims. */
/** True when some verified claim holds this figure. */
function onDeck(x: number, claims: VerifiedClaim[]): boolean {
  return claims.some((c) => (c.value !== null && valuesClose(c.value, x)) || valuesClose(normaliseClaim(c)?.value ?? NaN, x));
}

export function isGrounded(log: ToolCallLog, cited: VerifiedClaim[]): boolean {
  if (!log.outcome.ok || !isToolName(log.name)) return false;
  const skip = new Set(structuralArgs(log.name));
  const allowed: number[] = [];
  for (const c of cited) {
    if (c.value !== null) allowed.push(c.value);
    const t = normaliseClaim(c);
    if (t) {
      allowed.push(t.value);
      if (t.range) allowed.push(t.range.low, t.range.high);
    }
  }
  const figures: number[] = [];
  for (const [k, v] of Object.entries(log.outcome.input)) {
    if (skip.has(k) || v === null || v === undefined) continue;
    if (typeof v === 'number') figures.push(v);
    else if (Array.isArray(v)) figures.push(...v.filter((x): x is number => typeof x === 'number'));
  }
  return figures.length > 0 && figures.every((x) => allowed.some((a) => valuesClose(a, x))) && rightRolesAndPeriods(log.name, log.outcome.input as Record<string, unknown>, cited);
}

/** Which metric keys may feed each argument. A claim keyed as one of these cannot stand in for another. */
const ROLES: Record<string, string[]> = {
  tam: ['tam'],
  sam: ['sam'],
  som: ['som'],
  arr: ['arr'],
  mrr: ['mrr'],
  cac: ['cac'],
  claimedLtv: ['ltv'],
  claimedLtvCac: ['ltv_cac'],
  claimedPaybackMonths: ['payback_months'],
  cash: ['cash'],
  monthlyNetBurn: ['burn_monthly'],
  claimedMonths: ['runway_months'],
  arpuMonthly: ['arpu_monthly'],
  revenueAnnual: ['arpu_annual', 'acv'],
  churnMonthly: ['churn_monthly'],
  churnAnnual: ['churn_annual'],
  grossMargin: ['gross_margin'],
};
const KEYED = new Set(Object.values(ROLES).flat());
const PER_YEAR = { monthly: 12, quarterly: 4, annual: 1 } as const;

/**
 * A right number in the wrong place is not proof: TAM passed as SAM, one period for three years, twelve payments
 * of a yearly price. Where code cannot confirm the place or the period, the finding is a judgement (MEDIUM).
 */
function rightRolesAndPeriods(tool: ToolName, input: Record<string, unknown>, cited: VerifiedClaim[]): boolean {
  const typed = typedClaims(cited);
  const holding = (x: unknown) => (typeof x === 'number' ? typed.filter((c) => valuesClose(c.t.value, x) || (c.claim.value !== null && valuesClose(c.claim.value, x))) : []);
  for (const [arg, allowed] of Object.entries(ROLES)) {
    const held = holding(input[arg]);
    if (held.length && held.every((c) => KEYED.has(claimMetric(c.claim)) && !allowed.includes(claimMetric(c.claim)))) return false;
  }
  const words = cited.map((c) => `${c.quote} ${c.statement}`).join(' ');
  if (tool === 'growth_rate') {
    const month = (p: NonNullable<ReturnType<typeof normaliseClaim>>['period']) => (p?.year ? p.year * 12 + (p.month ?? (p.quarter ? p.quarter * 3 : p.half ? p.half * 6 : 12)) : null);
    const step = { month: 1, quarter: 3, year: 12 }[input.periodUnit as 'month' | 'quarter' | 'year'];
    const ends = [holding(input.end), holding(input.start)].map((list) => list.map((c) => month(c.t.period)).filter((m): m is number => m !== null));
    if (!ends[0]!.some((end) => ends[1]!.some((start) => (end - start) / step === input.periods))) return false;
  }
  if (tool === 'bottom_up_market') {
    const cadences = holding(input.price).flatMap((c) => (c.t.cadence ? [PER_YEAR[c.t.cadence]] : []));
    if (cadences.length ? !cadences.includes(input.perYear as 1 | 4 | 12) : input.perYear !== 1) return false;
  }
  if (tool === 'revenue_math') {
    const [arr, mrr] = [holding(input.arr)[0], holding(input.mrr)[0]];
    if (arr && mrr && (differentDates(arr, mrr) || NOT_RUNNING.test(words))) return false;
  }
  if (tool === 'runway' && countsTheRaise(words)) return false;
  // One breakdown is on one slide; lines added across slides are not.
  if (tool === 'share_sum' && new Set(cited.map((c) => c.verification.page)).size > 1) return false;
  return true;
}

/** Calculator arguments whose bounds go by another name. */
const BOUND_KEY: Record<string, string> = { arpuMonthly: 'revenue', revenueAnnual: 'revenue', churnMonthly: 'churn', churnAnnual: 'churn' };

/**
 * The same call as the slides word it: "18+" and "under $125K" are bounds, a quarterly burn is a third a month,
 * and some pairs are not comparable at all (null). `capped`: an input is not certain enough for a serious finding.
 */
function asWorded(call: ToolCallLog, cited: VerifiedClaim[], deck: VerifiedClaim[]): { result: ToolResult; capped: boolean } | null {
  if (!call.outcome.ok || !isToolName(call.name)) return null;
  const typed = typedClaims(cited);
  const input: Record<string, unknown> = { ...call.outcome.input };
  const bounds: Record<string, Interval> = {};
  const holder: Record<string, TypedClaim> = {};
  let restated = false;
  for (const [arg, value] of Object.entries(call.outcome.input)) {
    if (typeof value !== 'number' || structuralArgs(call.name).includes(arg)) continue;
    const held = typed.find((c) => (!ROLES[arg] || ROLES[arg].includes(c.metric)) && (valuesClose(c.t.value, value) || (c.claim.value !== null && valuesClose(c.claim.value, value))));
    if (!held) continue;
    holder[arg] = held;
    let factor = 1;
    if (arg === 'monthlyNetBurn') {
      const months = burnMonths(held.claim, held.t);
      if (months === null) return null;
      factor = 1 / months;
    } else if (arg === 'claimedMonths' || arg === 'claimedPaybackMonths') {
      const months = monthsPerUnit(held.claim, held.t.unit);
      if (months === null) return null;
      factor = months;
    } else if ((arg === 'arpuMonthly' || arg === 'churnMonthly') && saysYearlyOnly(held.claim)) return null;
    if (factor !== 1) {
      input[arg] = value * factor;
      restated = true;
    }
    if (isBounded(held.t)) {
      const [low, high] = intervalOf(held.t);
      bounds[BOUND_KEY[arg] ?? arg] = [low * factor, high * factor];
    }
  }

  let capped = false;
  const words = (c?: TypedClaim) => (c ? `${c.claim.quote} ${c.claim.statement}` : '');
  if (call.name === 'revenue_math' && holder.arr && holder.mrr && !sameScope(holder.arr.claim, holder.mrr.claim)) return null;
  if (call.name === 'market_funnel') {
    const narrower = (outer?: TypedClaim, inner?: TypedClaim) => outer && inner && inner.t.value > outer.t.value && placesOf(outer.claim).some((p) => !placesOf(inner.claim).includes(p));
    if (narrower(holder.tam, holder.sam) || narrower(holder.sam, holder.som) || narrower(holder.tam, holder.som)) return null;
  }
  if (call.name === 'runway') {
    const burnWords = words(holder.monthlyNetBurn) || typed.filter((c) => c.metric === 'burn_monthly').map(words).join(' ');
    const all = `${burnWords} ${words(holder.claimedMonths)}`;
    if (MAKES_MONEY.test(all) || (NET_OF_REVENUE.test(words(holder.claimedMonths)) && !/\bnet\b/i.test(burnWords))) return null;
    if (GROSS_BURN.test(burnWords)) {
      if (typedClaims(deck).some((c) => REVENUE_METRIC.test(c.metric) && c.t.value > 0)) return null;
      capped = true;
    }
  }

  let result = call.outcome.result;
  if (restated || Object.keys(bounds).length) {
    const calculator = TOOLS[call.name] as unknown as { run: (i: Record<string, unknown>) => ToolResult };
    result = calculator.run({ ...input, bounds });
    if (restated) delete result.needed;
  }
  return { result: inCurrency(result, moneySign(cited.map((c) => c.quote).join(' '), cited.map((c) => c.unit))), capped: capped || Boolean(result.assumed) };
}

/** The model sometimes adds up things that are not parts of one whole (four quarters' revenue as "shares"). */
export function notShares(r: { tool: string; result: unknown }): boolean {
  const sum = (r.result as { sum?: number } | undefined)?.sum;
  return r.tool === 'share_sum' && sum !== undefined && (sum > 1.5 || sum < 0.5);
}

/**
 * The model reads table cells as written. Where a cited cell sits under "$ in thousands", the calculator is run
 * again on its true size. Null: the size of a cited figure cannot be told.
 */
function atTableScale(call: ToolCallLog, cited: VerifiedClaim[]): ToolCallLog | null {
  if (cited.some((c) => c.verification.scale === null)) return null;
  const scaled = cited.filter((c) => (c.verification.scale ?? 1) !== 1);
  if (!scaled.length || !call.outcome.ok || !isToolName(call.name)) return call;
  const truth = cited.flatMap((c) => normaliseClaim(c)?.value ?? []);
  const skip = new Set(structuralArgs(call.name));
  let unclear = false;
  let changed = false;
  const fix = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(fix);
    if (typeof x !== 'number' || truth.some((v) => valuesClose(v, x))) return x;
    const sizes = [...new Set(scaled.filter((c) => c.value !== null && valuesClose(c.value, x)).map((c) => c.verification.scale!))];
    if (sizes.length === 0) return x;
    if (sizes.length > 1) unclear = true;
    changed = true;
    return x * sizes[0]!;
  };
  const args = Object.fromEntries(Object.entries(call.args).map(([k, v]) => [k, skip.has(k) ? v : fix(v)]));
  if (unclear) return null;
  return changed ? { ...call, args, outcome: callTool(call.name, args) } : call;
}

/**
 * A stated growth rate is proven wrong only by its own series: the same measure, on one slide, with a value for
 * each end year of the period the rate states. A monthly rate that states no years needs no years, but still
 * may not be set against another measure.
 */
function backedBySeries(input: Record<string, unknown>, cited: VerifiedClaim[], deck: VerifiedClaim[]): boolean {
  const typed = typedClaims(cited);
  const near = (v: unknown) => (c: (typeof typed)[number]) => typeof v === 'number' && valuesClose(c.t.value, v);
  const rates = typed.filter((c) => (c.t.unit === 'ratio' && near(input.claimedRate)(c)) || (c.t.unit === 'multiple' && near(input.claimedMultiple)(c)));
  const figures = typed.filter((c) => c.t.unit !== 'ratio' && c.t.unit !== 'multiple');
  const [starts, ends] = [figures.filter(near(input.start)), figures.filter(near(input.end))];
  return rates.some((rate) => {
    const subject = rateSubject(rate.claim);
    if (subject === null) return false;
    const span = yearSpan(rate.claim);
    const yearly = input.periodUnit === 'year' || span !== null || /cagr|yoy|annual|year/i.test(`${rate.claim.metric} ${rate.claim.quote}`);
    if (!yearly) {
      if (subject && ends.some((e) => seriesKey(e.metric) !== subject)) return false;
      return !starts.length || !ends.length || starts.some((s) => ends.some((e) => seriesKey(s.metric) === seriesKey(e.metric)));
    }
    if (!span || !subject || input.periodUnit !== 'year' || input.periods !== span[1] - span[0]) return false;
    const inYear = (c: (typeof typed)[number], year: number) => {
      const p = c.t.period;
      return p?.year === year && !p.quarter && !p.half && !p.month && c.t.cadence !== 'monthly' && c.t.cadence !== 'quarterly' && seriesKey(c.metric) === subject && !NOT_A_POINT.test(`${c.claim.quote} ${c.claim.statement}`);
    };
    // Two values for one year on the series' slide (organic and total, say) are not one series.
    const onlyValue = (c: (typeof typed)[number], year: number) =>
      typedClaims(deck).every((o) => o.claim.verification.page !== c.claim.verification.page || !inYear(o, year) || valuesClose(o.t.value, c.t.value, CONSISTENCY_BAND));
    return starts.some(
      (s) => inYear(s, span[0]) && onlyValue(s, span[0]) && ends.some((e) => inYear(e, span[1]) && onlyValue(e, span[1]) && e.claim.verification.page === s.claim.verification.page && e.t.unit === s.t.unit),
    );
  });
}

/** A judgement with no calculator, on figures whose own words do not let them be compared. */
function cannotBeCompared(claims: VerifiedClaim[]): boolean {
  return claims.some((a, i) => claims.slice(i + 1).some((b) => a.verification.page !== b.verification.page && !mayConflict(a, b)));
}

/** Categories that are pure arithmetic: a calculator exists, so a finding without one of its results is dropped. */
const CALCULATED: ReadonlySet<string> = new Set(['arithmetic', 'unit_economics', 'runway', 'share_sum', 'bottom_up_market', 'growth', 'market_funnel']);

export function finaliseFindings(submitted: unknown[], input: AuditorInput, log: ToolCallLog[]): { findings: Finding[]; dropped: Dropped[] } {
  const byId = new Map(input.claims.filter((c) => c.verification.status !== 'rejected').map((c) => [c.id, c]));
  const findings: Finding[] = [];
  const dropped: Dropped[] = [];
  const usedCalls = new Set<number>();

  for (const raw of submitted) {
    const parsed = SubmittedFindingSchema.safeParse(raw);
    if (!parsed.success) {
      dropped.push({ submitted: raw, reason: 'invalid', detail: parsed.error.issues.map((i) => i.message).join('; ') });
      continue;
    }
    const f: SubmittedFinding = parsed.data;
    const cited = f.claim_ids.map((id) => byId.get(id));
    if (cited.some((c) => !c)) {
      dropped.push({ submitted: raw, reason: 'unknown_claim', detail: f.claim_ids.filter((id) => !byId.has(id)).join(', ') });
      continue;
    }
    const claims = cited as VerifiedClaim[];

    let verdict: Finding['verdict'] = f.verdict;
    let grounded = false;
    let tool: ToolName | undefined;
    let working: string[] = [];
    let implied: Finding['implied'] = [];
    let needed: Finding['needed'];
    let explanation = f.explanation;
    let capped = false;
    if (f.tool_call_id !== null) {
      const made = log[f.tool_call_id];
      if (!made || !made.outcome.ok) {
        dropped.push({ submitted: raw, reason: 'unknown_tool_call', detail: String(f.tool_call_id) });
        continue;
      }
      const call = atTableScale(made, claims);
      if (!call || !call.outcome.ok) {
        dropped.push({ submitted: raw, reason: 'tool_unverifiable' });
        continue;
      }
      const worded = asWorded(call, claims, [...byId.values()]);
      if (!worded) {
        dropped.push({ submitted: raw, reason: 'not_comparable' });
        continue;
      }
      const r = worded.result;
      capped = worded.capped;
      // The tool, not the model, decides whether the math holds.
      if (r.verdict === 'consistent') {
        dropped.push({ submitted: raw, reason: 'tool_says_consistent' });
        continue;
      }
      if (r.verdict === 'unverifiable' || notShares(r)) {
        dropped.push({ submitted: raw, reason: 'tool_unverifiable' });
        continue;
      }
      if (usedCalls.has(call.id)) {
        dropped.push({ submitted: raw, reason: 'duplicate' });
        continue;
      }
      if (r.tool === 'growth_rate' && !backedBySeries(call.outcome.input as Record<string, unknown>, claims, [...byId.values()])) {
        dropped.push({ submitted: raw, reason: 'no_series' });
        continue;
      }
      usedCalls.add(call.id);
      verdict = r.verdict;
      grounded = isGrounded(call, claims);
      tool = r.tool;
      working = r.working;
      // "Deck says" only for a figure that is on the deck: a number the model converted itself is not.
      implied = r.implied.map(({ deckValue, ...rest }) => (deckValue !== undefined && onDeck(deckValue, [...byId.values()]) ? { ...rest, deckValue } : rest));
      explanation = r.explanation;
      needed = r.needed;
    } else if (verdict !== 'aggressive') {
      verdict = 'flag';
    }

    // A repeat of a code finding: same category on a shared claim, or (the model often renames the category)
    // two or more claims that a code finding already covers entirely.
    const dupOfRules = input.rules.findings.some(
      (rf) => (rf.category === f.category && rf.claimIds.some((id) => f.claim_ids.includes(id))) || (f.claim_ids.length >= 2 && f.claim_ids.every((id) => rf.claimIds.includes(id))),
    );
    if (dupOfRules) {
      dropped.push({ submitted: raw, reason: 'duplicate' });
      continue;
    }

    // A sum or ratio the model worked out itself, with no calculator behind it, is not a finding.
    if (tool === undefined && CALCULATED.has(f.category)) {
      dropped.push({ submitted: raw, reason: 'no_tool' });
      continue;
    }

    if (tool === undefined && f.category === 'cross_slide_conflict' && cannotBeCompared(claims)) {
      dropped.push({ submitted: raw, reason: 'not_comparable' });
      continue;
    }

    const pages = [...new Set(claims.map((c) => c.verification.page))].sort((a, b) => a - b);
    // A cross-slide judgement with no calculator behind it is shown as the quoted lines themselves, written by
    // code: the model's own sentence about them has come out muddled, and only the quotes are verified.
    const sideBySide = tool === undefined && f.category === 'cross_slide_conflict' && pages.length > 1;
    if (sideBySide) {
      explanation = `The Auditor reads these as figures that should agree. ${[...claims].sort((a, b) => a.verification.page - b.verification.page).map((c) => `Slide ${c.verification.page}: “${c.quote}”`).join('. ')}.`;
    }
    findings.push({
      id: '',
      category: f.category,
      severity: capped && verdict === 'inconsistent' ? 'medium' : assignSeverity({ origin: 'auditor', category: f.category, verdict, grounded }),
      origin: 'auditor',
      verdict,
      // With no calculator behind a cross-slide judgement, the headline says only what is certain: which slides.
      title: sideBySide ? `Slides ${pages.join(' and ')} do not agree` : f.title,
      subject: [...new Set(claims.map((c) => claimMetric(c)))].sort().join(','),
      explanation,
      claimIds: f.claim_ids,
      pages,
      ...(tool ? { tool } : {}),
      working,
      implied,
      ...(needed ? { needed } : {}),
      grounded,
    });
  }
  return { findings, dropped };
}

export async function runAuditor(input: AuditorInput, api: StepApi): Promise<AuditorOutput> {
  const calcDecls = Object.values(TOOLS).map((t) => t.decl);
  const contents: Turn[] = [{ role: 'user', parts: [{ kind: 'text', text: auditorDataBlock(input) }] }];
  const log: ToolCallLog[] = [];
  let nudged = false;

  for (let round = 0; round < AUDITOR_MAX_ROUNDS; round++) {
    const last = round === AUDITOR_MAX_ROUNDS - 1;
    const req: EngineRequest = {
      agent: 'auditor',
      system: AUDITOR_SYSTEM,
      contents: [...contents],
      tools: last ? [SUBMIT_FINDINGS] : [...calcDecls, SUBMIT_FINDINGS],
      toolMode: last || nudged ? 'any' : 'auto',
      temperature: AUDITOR_TEMPERATURE,
    };
    const res = await api.call(req);
    if (res.functionCalls.length === 0) {
      if (nudged) break;
      nudged = true;
      contents.push({ role: 'model', parts: [{ kind: 'text', text: res.text || '(no tool call)' }] });
      contents.push({ role: 'user', parts: [{ kind: 'text', text: 'Call submit_findings now (an empty list if nothing new is wrong).' }] });
      continue;
    }
    contents.push({ role: 'model', parts: res.functionCalls.map((fc): Part => ({ kind: 'functionCall', name: fc.name, args: fc.args, ...(fc.thoughtSignature ? { thoughtSignature: fc.thoughtSignature } : {}) })) });

    const responses: Part[] = [];
    let submit: FunctionCall | undefined;
    for (const fc of res.functionCalls) {
      if (fc.name === 'submit_findings') {
        submit ??= fc;
        continue;
      }
      const entry: ToolCallLog = { id: log.length, name: fc.name, args: fc.args, outcome: callTool(fc.name, fc.args) };
      log.push(entry);
      responses.push({ kind: 'functionResponse', name: fc.name, response: toolResponse(entry) });
      api.partial({ kind: 'auditor_tool', name: fc.name, ok: entry.outcome.ok, verdict: entry.outcome.ok ? entry.outcome.result.verdict : 'error' });
    }
    if (submit) {
      const list = Array.isArray(submit.args.findings) ? submit.args.findings : [];
      const { findings, dropped } = finaliseFindings(list, input, log);
      for (const f of findings) api.partial({ kind: 'finding', finding: f });
      return { findings, toolCalls: log, dropped, rounds: round + 1, submitted: true };
    }
    contents.push({ role: 'user', parts: responses });
  }
  return { findings: [], toolCalls: log, dropped: [], rounds: AUDITOR_MAX_ROUNDS, submitted: false };
}
