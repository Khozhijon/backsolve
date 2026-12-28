/**
 * Calculator tools (deterministic, no model). The Auditor and the rules pass
 * call these; the model never does arithmetic itself. Each tool returns a
 * verdict, the formula with numbers filled in, and `implied` values: what you
 * would have to believe for the deck's claim to hold (the "backsolve").
 *
 * All rates are fractions (4% = 0.04). Money is in one currency per call.
 *
 * Every input may carry `bounds` ("18+", "under $125K", "~7×"): a check speaks only when nothing inside them
 * makes the claim true. The model never sets them; code reads them from the slide's words.
 */

import { at, closest, quantifier, type Bounds, type Interval } from '../verify/bounds';

// ---- Named thresholds (judges: every flag comes from one of these) ----

/** Claimed vs recomputed values within this relative gap count as consistent (rounding on slides). */
export const REL_TOLERANCE = 0.05;
/** A claimed growth rate within this many percentage points of the recomputed one is consistent. */
export const GROWTH_TOLERANCE_PP = 0.02;
/** MRR × 12 vs ARR, or the same metric on two slides: gaps above this are conflicts (architecture §2). */
export const CONSISTENCY_BAND = 0.02;
/** SOM above this share of SAM within SOM_HORIZON_YEARS is aggressive unless explained. */
export const SOM_SHARE_MAX = 0.1;
export const SOM_HORIZON_YEARS = 5;
/** Bottom-up market math more than this factor away from the claimed market is inconsistent. */
export const BOTTOM_UP_MAX_GAP = 3;
/** Use-of-funds or cap-table shares must sum to 100% within this many percentage points. */
export const SHARE_SUM_TOLERANCE_PP = 0.005;
/** Each whole-percent share can be out by half a point from rounding; never forgive more than this in all. */
export const SHARE_ROUNDING_MAX_PP = 0.02;
/** A stated growth rate that, compounded over the series, ends this much above it is worth a second look. */
export const GROWTH_COMPOUND_MAX = 1.2;
/** A forecast year-over-year multiple above this (after the first forecast year) is a hockey stick. */
export const PROJECTION_MAX_YOY = 3;
/** Runway: a claim within this many months of cash ÷ burn is consistent. */
export const RUNWAY_TOLERANCE_MONTHS = 1;

export type Verdict = 'consistent' | 'inconsistent' | 'aggressive' | 'unverifiable';

export interface Implied {
  key: string;
  label: string;
  value: number;
  unit: 'ratio' | 'money' | 'months' | 'multiple' | 'count';
  /** What the deck itself says for the same quantity, when it says it. */
  deckValue?: number;
  /** The deck's money sign, when it is not the dollar. */
  currency?: string;
}

/**
 * "What would have to be true": a figure the deck states, and what one input would have to be for it to hold.
 * Never advice to change a figure. Set only when the sum is proven wrong; `settleNeeded` drops it from anything less.
 */
export interface Needed {
  /** The stated figure, e.g. "the $575M market size". */
  claim: string;
  /** Each is enough on its own, with the other inputs as stated. */
  options: NeededOption[];
}

export interface NeededOption {
  value: number;
  /** `amount`: money or a count, settled later from the unit of the claim that states it. */
  unit: Implied['unit'] | 'amount';
  /** What the deck says for the same input. */
  stated: number;
  /** Words before and after the figure. "{noun}" becomes what the deck counts ("restaurants"). */
  lead?: string;
  tail?: string;
  /** The stated count that "{noun}" names. */
  countOf?: number;
  /** The deck's money sign, when it is not the dollar. */
  currency?: string;
}

export interface ToolResult {
  tool: ToolName;
  verdict: Verdict;
  /** Formula with the numbers filled in, shown in the "Working" panel. */
  working: string[];
  result: Record<string, number>;
  implied: Implied[];
  explanation: string;
  /** Relative gap between claimed and recomputed, when there is one. */
  gap?: number;
  needed?: Needed[];
  /** An input the deck never stated was assumed: such a result is never serious. */
  assumed?: boolean;
}

export type ToolName =
  | 'growth_rate'
  | 'market_funnel'
  | 'bottom_up_market'
  | 'unit_economics'
  | 'runway'
  | 'revenue_math'
  | 'share_sum'
  | 'projection_shape'
  | 'written_product';

const relGap = (claimed: number, actual: number) =>
  actual === 0 ? (claimed === 0 ? 0 : Infinity) : Math.abs(claimed - actual) / Math.abs(actual);

export const fmtPct = (x: number, digits = 1) => `${(x * 100).toFixed(digits)}%`;
export const fmtNum = (x: number) => {
  const a = Math.abs(x);
  if (a >= 1e9) return `${+(x / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${+(x / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${+(x / 1e3).toFixed(1)}K`;
  return x.toLocaleString('en-US', { maximumFractionDigits: 2 });
};
const withNeeded = (needed: Needed[]) => (needed.length ? { needed } : {});
const whole = (x: number) => x.toLocaleString('en-US', { maximumFractionDigits: 2 });
/** Money in explanations: $2.1M, −$150K. Counts keep fmtNum. */
export const fmtUsd = (x: number) => `${x < 0 ? '−' : ''}$${fmtNum(Math.abs(x))}`;

/** Calculators write money in dollars; a deck in euros or pounds reads it in its own sign. */
export function inCurrency(r: ToolResult, sign: string): ToolResult {
  if (sign === '$') return r;
  const swap = (s: string) => s.replace(/\$(?=\d)/g, sign);
  const option = (o: NeededOption): NeededOption => ({ ...o, currency: sign, ...(o.lead ? { lead: swap(o.lead) } : {}), ...(o.tail ? { tail: swap(o.tail) } : {}) });
  return {
    ...r,
    working: r.working.map(swap),
    explanation: swap(r.explanation),
    implied: r.implied.map((i) => ({ ...i, label: swap(i.label), currency: sign })),
    ...(r.needed ? { needed: r.needed.map((n) => ({ claim: swap(n.claim), options: n.options.map(option) })) } : {}),
  };
}

// ---- growth_rate ----

export interface GrowthInput {
  start: number;
  end: number;
  /** Number of periods between start and end (e.g. 3 years, 18 months). */
  periods: number;
  periodUnit: 'year' | 'month';
  /** Claimed growth rate per period, as a fraction (e.g. 1.2 for "120% YoY"). */
  claimedRate?: number | null;
  /** Claimed overall multiple ("3x in two years"). */
  claimedMultiple?: number | null;
  bounds?: Bounds;
}

export function growthRate(i: GrowthInput): ToolResult {
  if (!(i.start > 0) || !(i.end > 0) || !(i.periods > 0)) {
    return unverifiable('growth_rate', 'Growth needs a positive start, end and number of periods.');
  }
  const multiple = i.end / i.start;
  const rate = multiple ** (1 / i.periods) - 1;
  const [start, end] = [at(i.bounds, 'start', i.start), at(i.bounds, 'end', i.end)];
  const multiples: Interval = [end[0] / start[1], end[1] / start[0]];
  const rates: Interval = [multiples[0] ** (1 / i.periods) - 1, multiples[1] ** (1 / i.periods) - 1];
  const per = i.periodUnit === 'year' ? 'year' : 'month';
  const working = [
    `multiple = ${fmtNum(i.end)} ÷ ${fmtNum(i.start)} = ${multiple.toFixed(2)}×`,
    `rate per ${per} = ${multiple.toFixed(2)}^(1/${i.periods}) − 1 = ${fmtPct(rate)}`,
  ];
  const implied: Implied[] = [{ key: 'implied_rate', label: `Growth per ${per} needed`, value: rate, unit: 'ratio' }];
  let verdict: Verdict = 'consistent';
  let explanation = `Going from ${fmtNum(i.start)} to ${fmtNum(i.end)} in ${i.periods} ${per}${i.periods === 1 ? '' : 's'} needs ${fmtPct(rate)} per ${per}.`;
  let gap: number | undefined;
  if (i.claimedRate != null) {
    implied[0]!.deckValue = i.claimedRate;
    const claim = at(i.bounds, 'claimedRate', i.claimedRate);
    const [c, k] = closest(claim, rates);
    gap = Math.abs(c - k);
    if (gap > GROWTH_TOLERANCE_PP && relGap(c, k) > REL_TOLERANCE) {
      verdict = 'inconsistent';
      explanation += ` The deck says ${quantifier(claim)}${fmtPct(i.claimedRate)}.`;
    } else if (c > k && relGap(c, k) > REL_TOLERANCE) {
      // Under two points a period, but it adds up: 10% against 8.1% is a quarter higher after a year.
      const overshoot = ((1 + c) / (1 + k)) ** i.periods;
      if (overshoot > GROWTH_COMPOUND_MAX) {
        verdict = 'aggressive';
        explanation += ` The deck says ${fmtPct(i.claimedRate)}: over ${i.periods} ${per}s that would end ${fmtPct(overshoot - 1, 0)} higher than the series does.`;
      }
    }
  }
  const needed: Needed[] = [];
  const endOption = (value: number): NeededOption => ({ value, unit: 'amount', stated: i.end, lead: 'a latest figure of ' });
  if (i.claimedRate != null && verdict === 'inconsistent') {
    needed.push({ claim: `${fmtPct(i.claimedRate)} growth a ${per} over ${i.periods} ${per}s`, options: [endOption(i.start * (1 + i.claimedRate) ** i.periods)] });
  }
  if (i.claimedMultiple != null) {
    const claim = at(i.bounds, 'claimedMultiple', i.claimedMultiple);
    const g = relGap(...closest(claim, multiples));
    if (g > REL_TOLERANCE) {
      needed.push({ claim: `${i.claimedMultiple}× growth`, options: [endOption(i.start * i.claimedMultiple)] });
      verdict = 'inconsistent';
      explanation += ` The deck says ${quantifier(claim)}${i.claimedMultiple}×, the numbers give ${multiple.toFixed(2)}×.`;
      gap = Math.max(gap ?? 0, g);
    }
  }
  return { tool: 'growth_rate', verdict, working, result: { multiple, rate }, implied, explanation, ...(gap !== undefined ? { gap } : {}), ...withNeeded(needed) };
}

// ---- market_funnel ----

export interface FunnelInput {
  tam?: number | null;
  sam?: number | null;
  som?: number | null;
  /** Years to reach the SOM, if stated. */
  years?: number | null;
  bounds?: Bounds;
}

export function marketFunnel(i: FunnelInput): ToolResult {
  const { tam, sam, som } = i;
  const present = [tam, sam, som].filter((v) => v != null).length;
  if (present < 2) return unverifiable('market_funnel', 'Needs at least two of TAM, SAM and SOM.');
  const working: string[] = [];
  const result: Record<string, number> = {};
  const implied: Implied[] = [];
  const problems: string[] = [];
  if (tam != null && sam != null) {
    working.push(`SAM ÷ TAM = ${fmtUsd(sam)} ÷ ${fmtUsd(tam)} = ${fmtPct(sam / tam)}`);
    result.samShareOfTam = sam / tam;
    if (at(i.bounds, 'sam', sam)[0] > at(i.bounds, 'tam', tam)[1]) problems.push(`SAM (${fmtUsd(sam)}) is larger than TAM (${fmtUsd(tam)}).`);
  }
  if (sam != null && som != null) {
    const share = som / sam;
    working.push(`SOM ÷ SAM = ${fmtUsd(som)} ÷ ${fmtUsd(sam)} = ${fmtPct(share)}`);
    result.somShareOfSam = share;
    if (som <= sam && (tam == null || sam <= tam)) implied.push({ key: 'som_share_of_sam', label: 'Share of SAM the SOM implies', value: share, unit: 'ratio' });
    if (at(i.bounds, 'som', som)[0] > at(i.bounds, 'sam', sam)[1]) problems.push(`SOM (${fmtUsd(som)}) is larger than SAM (${fmtUsd(sam)}).`);
  } else if (tam != null && som != null && at(i.bounds, 'som', som)[0] > at(i.bounds, 'tam', tam)[1]) {
    problems.push(`SOM (${fmtUsd(som)}) is larger than TAM (${fmtUsd(tam)}).`);
  }
  if (problems.length) {
    return { tool: 'market_funnel', verdict: 'inconsistent', working, result, implied, explanation: problems.join(' ') };
  }
  const share = result.somShareOfSam;
  const withinHorizon = i.years == null || i.years <= SOM_HORIZON_YEARS;
  // The smallest share the two figures' words allow.
  const least = sam != null && som != null ? at(i.bounds, 'som', som)[0] / at(i.bounds, 'sam', sam)[1] : 0;
  if (share !== undefined && least > SOM_SHARE_MAX && withinHorizon) {
    const when = i.years != null ? ` within ${i.years} years` : '';
    return {
      tool: 'market_funnel',
      verdict: 'aggressive',
      working,
      result,
      implied,
      explanation: `The SOM is ${fmtPct(share)} of SAM${when}; above ${fmtPct(SOM_SHARE_MAX, 0)} is aggressive unless the deck explains it.`,
    };
  }
  return { tool: 'market_funnel', verdict: 'consistent', working, result, implied, explanation: 'TAM ≥ SAM ≥ SOM holds.' };
}

// ---- bottom_up_market ----

export interface BottomUpInput {
  customers: number;
  /** Price per purchase or per period. */
  price: number;
  /** Purchases per year per customer (12 for a monthly subscription). */
  perYear: number;
  claimedMarket: number;
  /**
   * True when the slide itself writes the multiplication ("214,000 × $2,220 = $575M").
   * Then it is arithmetic and REL_TOLERANCE applies, not the 3× estimate band.
   */
  explicitProduct?: boolean | null;
  bounds?: Bounds;
}

export function bottomUpMarket(i: BottomUpInput): ToolResult {
  if (!(i.customers > 0) || !(i.price > 0) || !(i.perYear > 0) || !(i.claimedMarket > 0)) {
    return unverifiable('bottom_up_market', 'Needs positive customers, price, frequency and claimed market size.');
  }
  const computed = i.customers * i.price * i.perYear;
  const [customers, price] = [at(i.bounds, 'customers', i.customers), at(i.bounds, 'price', i.price)];
  const [claimed, possible] = closest(at(i.bounds, 'claimedMarket', i.claimedMarket), [customers[0] * price[0] * i.perYear, customers[1] * price[1] * i.perYear]);
  const factor = Math.max(computed / i.claimedMarket, i.claimedMarket / computed);
  const working = [`${fmtNum(i.customers)} customers × ${fmtUsd(i.price)} × ${i.perYear}/yr = ${fmtUsd(computed)}`, `claimed: ${fmtUsd(i.claimedMarket)} (${factor.toFixed(1)}× apart)`];
  const impliedPrice = i.claimedMarket / (i.customers * i.perYear);
  const implied: Implied[] = i.explicitProduct
    ? // The slide writes the sum out: compare its answer with the right one.
      [{ key: 'implied_market', label: 'Market size the slide’s own numbers give', value: computed, unit: 'money', deckValue: i.claimedMarket }]
    : [{ key: 'implied_annual_spend', label: 'Annual spend per customer the claimed market needs', value: impliedPrice * i.perYear, unit: 'money', deckValue: i.price * i.perYear }];
  const gap = relGap(i.claimedMarket, computed);
  const off = i.explicitProduct ? relGap(claimed, possible) > REL_TOLERANCE : Math.max(possible / claimed, claimed / possible) > BOTTOM_UP_MAX_GAP;
  const verdict: Verdict = off ? 'inconsistent' : 'consistent';
  const explanation = !off
    ? i.explicitProduct
      ? `The written multiplication holds (${fmtUsd(computed)}).`
      : `Bottom-up math (${fmtUsd(computed)}) is within ${BOTTOM_UP_MAX_GAP}× of the claimed market.`
    : i.explicitProduct
      ? `The slide's own multiplication gives ${fmtUsd(computed)}, not ${fmtUsd(i.claimedMarket)} (${fmtPct(gap)} off).`
      : `Customers × price × frequency gives ${fmtUsd(computed)}, ${factor.toFixed(1)}× away from the claimed ${fmtUsd(i.claimedMarket)}.`;
  const each = i.perYear === 1 ? '' : i.perYear === 12 ? ' a month' : ' a purchase';
  const needed: Needed[] = off
    ? [
        {
          claim: `the ${fmtUsd(i.claimedMarket)} market size`,
          options: [
            { value: i.claimedMarket / (i.price * i.perYear), unit: 'count', stated: i.customers, countOf: i.customers, tail: ` {noun} at ${fmtUsd(i.price)}${each} each` },
            { value: i.claimedMarket / (i.customers * i.perYear), unit: 'money', stated: i.price, countOf: i.customers, tail: `${each} from each of ${whole(i.customers)} {noun}` },
          ],
        },
      ]
    : [];
  return { tool: 'bottom_up_market', verdict, working, result: { computed, factor }, implied, explanation, gap, ...withNeeded(needed) };
}

// ---- unit_economics ----

export interface UnitEconomicsInput {
  /** Average revenue per customer per month. */
  arpuMonthly?: number | null;
  /** Average revenue (or contract value) per customer per year, for decks that work per year. */
  revenueAnnual?: number | null;
  grossMargin?: number | null;
  churnMonthly?: number | null;
  /** Yearly churn, for decks that state it per year. Used as written: the model must not convert it. */
  churnAnnual?: number | null;
  cac?: number | null;
  claimedLtv?: number | null;
  claimedLtvCac?: number | null;
  claimedPaybackMonths?: number | null;
  /** Keys: revenue, grossMargin, churn, cac, claimedLtv, claimedLtvCac, claimedPaybackMonths. */
  bounds?: Bounds;
}

export function unitEconomics(i: UnitEconomicsInput): ToolResult {
  const yearly = i.churnAnnual != null && i.churnMonthly == null;
  const churn = (yearly ? i.churnAnnual : i.churnMonthly) ?? 0;
  const arpuMonthly = i.arpuMonthly ?? (i.revenueAnnual != null ? i.revenueAnnual / 12 : 0);
  // Revenue per churn period: the deck's own yearly figure when it works per year.
  const revenue = yearly ? (i.revenueAnnual ?? arpuMonthly * 12) : arpuMonthly;
  const per = yearly ? 'annual' : 'monthly';
  const revenueName = yearly ? 'annual revenue per customer' : 'ARPU';
  const churnMonthly = yearly ? churn / 12 : churn;
  if (!(arpuMonthly > 0) || !(churn > 0) || churn >= 1) {
    return unverifiable('unit_economics', 'Needs a positive revenue per customer and a churn between 0% and 100%.');
  }
  const gm = i.grossMargin ?? null;
  const margin = gm ?? 1;
  const ltv = (revenue * margin) / churn;
  const ltvNoMargin = revenue / churn;
  // A margin the deck does not state can be anything up to 100%.
  const [R, C] = [at(i.bounds, 'revenue', revenue), at(i.bounds, 'churn', churn)];
  const M: Interval = gm != null ? at(i.bounds, 'grossMargin', gm) : [0, 1];
  const A: Interval = yearly ? [R[0] / 12, R[1] / 12] : R;
  const ltvRange: Interval = [(R[0] * M[0]) / C[1], (R[1] * M[1]) / C[0]];
  const working = [
    gm != null
      ? `LTV = ${revenueName} × gross margin ÷ ${per} churn = ${fmtUsd(revenue)} × ${fmtPct(gm, 0)} ÷ ${fmtPct(churn)} = ${fmtUsd(ltv)}`
      : `LTV = ${revenueName} ÷ ${per} churn = ${fmtUsd(revenue)} ÷ ${fmtPct(churn)} = ${fmtUsd(ltv)} (no gross margin given)`,
  ];
  const result: Record<string, number> = { ltv };
  const implied: Implied[] = [];
  const problems: string[] = [];
  let gap: number | undefined;
  // Without a stated gross margin the margin is our assumption, so nothing is solved for.
  const needed: Needed[] = [];
  const churnOption = (value: number): NeededOption[] => (value < 1 ? [{ value, unit: 'ratio', stated: churn, lead: `${per} churn of ` }] : []);
  // Only a revenue figure the deck itself gives in this period, never a converted one.
  const statedRevenue = yearly ? i.revenueAnnual : i.arpuMonthly;

  if (i.claimedLtv != null) {
    const claim = at(i.bounds, 'claimedLtv', i.claimedLtv);
    const g = relGap(...closest(claim, ltvRange));
    gap = g;
    if (g > REL_TOLERANCE) {
      if (gm != null && i.claimedLtv > 0) {
        needed.push({
          claim: `the ${fmtUsd(i.claimedLtv)} LTV`,
          options: [
            ...churnOption((revenue * margin) / i.claimedLtv),
            ...(statedRevenue != null ? [{ value: (i.claimedLtv * churn) / margin, unit: 'money' as const, stated: statedRevenue, tail: ` of ${yearly ? '' : 'monthly '}${revenueName}` }] : []),
          ],
        });
      }
      const noMargin = gm != null && relGap(i.claimedLtv, ltvNoMargin) <= REL_TOLERANCE;
      problems.push(
        noMargin
          ? `The deck's LTV (${fmtUsd(i.claimedLtv)}) matches ${revenueName} ÷ churn without gross margin; with ${fmtPct(gm!, 0)} margin it is ${fmtUsd(ltv)}.`
          : `The deck's LTV is ${quantifier(claim)}${fmtUsd(i.claimedLtv)}; its own inputs give ${fmtUsd(ltv)}${gm == null ? ' even at 100% gross margin, and no margin is stated' : ''}.`,
      );
    }
  }

  if (i.cac != null && i.cac > 0) {
    const ratio = ltv / i.cac;
    const payback = i.cac / (arpuMonthly * margin);
    result.ltvCac = ratio;
    result.paybackMonths = payback;
    working.push(`LTV:CAC = ${fmtUsd(ltv)} ÷ ${fmtUsd(i.cac)} = ${ratio.toFixed(1)}×`);
    working.push(`CAC payback = ${fmtUsd(i.cac)} ÷ (${fmtUsd(arpuMonthly)} a month × ${fmtPct(margin, 0)}) = ${payback.toFixed(1)} months`);
    const cacRange = at(i.bounds, 'cac', i.cac);
    if (i.claimedLtvCac != null) {
      const claim = at(i.bounds, 'claimedLtvCac', i.claimedLtvCac);
      const g = relGap(...closest(claim, [ltvRange[0] / cacRange[1], ltvRange[1] / cacRange[0]]));
      gap = Math.max(gap ?? 0, g);
      if (g > REL_TOLERANCE) {
        // Backsolve: the churn the claimed ratio needs.
        const neededChurn = (revenue * margin) / (i.claimedLtvCac * i.cac);
        implied.push({ key: `implied_churn_${per}`, label: `${yearly ? 'Yearly' : 'Monthly'} churn the claimed ${i.claimedLtvCac}× LTV:CAC needs`, value: neededChurn, unit: 'ratio', deckValue: churn });
        working.push(`churn needed for ${i.claimedLtvCac}× = ${fmtUsd(revenue)} × ${fmtPct(margin, 0)} ÷ (${i.claimedLtvCac} × ${fmtUsd(i.cac)}) = ${fmtPct(neededChurn, 2)}`);
        if (gm != null && i.claimedLtvCac > 0) {
          needed.push({ claim: `${i.claimedLtvCac}× LTV:CAC`, options: [{ value: ltv / i.claimedLtvCac, unit: 'money', stated: i.cac, tail: ' of CAC' }, ...churnOption(neededChurn)] });
        }
        problems.push(`The deck says LTV:CAC ${quantifier(claim)}${i.claimedLtvCac}×; at the stated ${fmtPct(churn)} ${per} churn it is ${ratio.toFixed(1)}×${gm == null ? ' even at 100% gross margin' : ''}. The claim needs ${fmtPct(neededChurn, 2)} ${per} churn.`);
      }
    }
    if (i.claimedPaybackMonths != null) {
      const claim = at(i.bounds, 'claimedPaybackMonths', i.claimedPaybackMonths);
      const [c, k] = closest(claim, [cacRange[0] / (A[1] * M[1]), cacRange[1] / (A[0] * M[0])]);
      const g = relGap(c, k);
      // A payback slower than stated only when the claim is the faster one: a cautious claim is not a finding.
      if (c < k && g > REL_TOLERANCE && k - c > 1) {
        implied.push({ key: 'payback_months', label: 'CAC payback from the deck’s own inputs', value: payback, unit: 'months', deckValue: i.claimedPaybackMonths });
        if (gm != null && i.claimedPaybackMonths > 0) {
          needed.push({ claim: `a ${i.claimedPaybackMonths}-month CAC payback`, options: [{ value: i.claimedPaybackMonths * arpuMonthly * margin, unit: 'money', stated: i.cac, tail: ' of CAC' }] });
        }
        problems.push(`The deck says ${quantifier(claim)}${i.claimedPaybackMonths}-month payback; its inputs give ${payback.toFixed(1)} months${gm == null ? ' even at 100% gross margin' : ''}.`);
        gap = Math.max(gap ?? 0, g);
      }
    }
  }
  // LTV and churn with no claimed ratio still gets its backsolve.
  if (problems.length && implied.length === 0 && i.claimedLtv != null && i.claimedLtv > 0) {
    implied.push({ key: 'ltv', label: 'LTV from the deck’s own inputs', value: ltv, unit: 'money', deckValue: i.claimedLtv });
  }
  // Figures that agree with each other can still lose money on every customer.
  const losing = problems.length === 0 && i.cac != null && at(i.bounds, 'cac', i.cac)[0] > ltvRange[1];
  return {
    tool: 'unit_economics',
    verdict: problems.length ? 'inconsistent' : losing ? 'aggressive' : 'consistent',
    working,
    result: { ...result, churnMonthly },
    implied,
    explanation: problems.length
      ? problems.join(' ')
      : losing
        ? `These inputs give an LTV of ${fmtUsd(ltv)} against a ${fmtUsd(i.cac!)} CAC (${(ltv / i.cac!).toFixed(2)}×): a customer costs more to win than they return.`
        : 'The unit economics agree with their own inputs.',
    ...(gap !== undefined ? { gap } : {}),
    ...withNeeded(needed),
    ...(gm == null && problems.length ? { assumed: true } : {}),
  };
}

// ---- CAC payback (code only: it needs no churn) ----

export function cacPayback(i: { arpuMonthly: number; grossMargin?: number | null; cac: number; claimedMonths: number; bounds?: Bounds }): ToolResult {
  if (!(i.arpuMonthly > 0) || !(i.cac > 0) || !(i.claimedMonths > 0)) return unverifiable('unit_economics', 'Needs positive revenue per customer, CAC and claimed payback.');
  const gm = i.grossMargin ?? null;
  const margin = gm ?? 1;
  const payback = i.cac / (i.arpuMonthly * margin);
  const A = at(i.bounds, 'revenue', i.arpuMonthly);
  const M: Interval = gm != null ? at(i.bounds, 'grossMargin', gm) : [0, 1];
  const cac = at(i.bounds, 'cac', i.cac);
  const claim = at(i.bounds, 'claimedPaybackMonths', i.claimedMonths);
  const [c, k] = closest(claim, [cac[0] / (A[1] * M[1]), cac[1] / (A[0] * M[0])]);
  const gap = relGap(c, k);
  const off = c < k && gap > REL_TOLERANCE && k - c > 1;
  const at100 = gm == null ? ' even at 100% gross margin' : '';
  return {
    tool: 'unit_economics',
    verdict: off ? 'inconsistent' : 'consistent',
    working: [`CAC payback = ${fmtUsd(i.cac)} ÷ (${fmtUsd(i.arpuMonthly)} a month × ${fmtPct(margin, 0)}) = ${payback.toFixed(1)} months`],
    result: { paybackMonths: payback },
    implied: off ? [{ key: 'payback_months', label: 'CAC payback from the deck’s own inputs', value: payback, unit: 'months', deckValue: i.claimedMonths }] : [],
    explanation: off ? `The deck says ${quantifier(claim)}${i.claimedMonths}-month payback; its inputs give ${payback.toFixed(1)} months${at100}.` : 'CAC payback agrees with its own inputs.',
    gap,
    ...(off && gm != null ? withNeeded([{ claim: `a ${i.claimedMonths}-month CAC payback`, options: [{ value: i.claimedMonths * i.arpuMonthly * margin, unit: 'money' as const, stated: i.cac, tail: ' of CAC' }] }]) : {}),
    ...(off && gm == null ? { assumed: true } : {}),
  };
}

// ---- ltv_cac_ratio (code only: the deck gives LTV, CAC and their ratio, but not what LTV is built from) ----

export function ltvCacRatio(i: { ltv: number; cac: number; claimed: number; bounds?: Bounds }): ToolResult {
  if (!(i.ltv > 0) || !(i.cac > 0) || !(i.claimed > 0)) return unverifiable('unit_economics', 'Needs positive LTV, CAC and claimed ratio.');
  const ratio = i.ltv / i.cac;
  const [ltv, cac] = [at(i.bounds, 'ltv', i.ltv), at(i.bounds, 'cac', i.cac)];
  const claim = at(i.bounds, 'claimed', i.claimed);
  const gap = relGap(...closest(claim, [ltv[0] / cac[1], ltv[1] / cac[0]]));
  const off = gap > REL_TOLERANCE;
  return {
    tool: 'unit_economics',
    verdict: off ? 'inconsistent' : 'consistent',
    working: [`LTV:CAC = ${fmtUsd(i.ltv)} ÷ ${fmtUsd(i.cac)} = ${ratio.toFixed(1)}×`],
    result: { ltvCac: ratio },
    implied: off ? [{ key: 'ltv_cac', label: 'LTV:CAC from the deck’s own LTV and CAC', value: ratio, unit: 'multiple', deckValue: i.claimed }] : [],
    ...(off
      ? withNeeded([
          {
            claim: `${i.claimed}× LTV:CAC`,
            options: [
              { value: i.ltv / i.claimed, unit: 'money' as const, stated: i.cac, tail: ' of CAC' },
              { value: i.cac * i.claimed, unit: 'money' as const, stated: i.ltv, tail: ' of LTV' },
            ],
          },
        ])
      : {}),
    explanation: off ? `The deck says LTV:CAC ${quantifier(claim)}${i.claimed}×; its own ${fmtUsd(i.ltv)} LTV and ${fmtUsd(i.cac)} CAC give ${ratio.toFixed(1)}×.` : 'LTV:CAC agrees with the deck’s own LTV and CAC.',
    gap,
  };
}

// ---- written_product (code only: reads a multiplication straight from the slide) ----

export function writtenProduct(i: { factors: Array<{ value: number; kind: 'currency' | 'percent' | 'count'; noun?: boolean; bound?: Interval }>; claimed: number; claimedBound?: Interval; monthly: boolean }): ToolResult {
  const money = i.factors.some((f) => f.kind === 'currency');
  const show = (f: { value: number; kind: string }) => (f.kind === 'percent' ? fmtPct(f.value / 100, 0) : f.kind === 'currency' ? fmtUsd(f.value) : fmtNum(f.value));
  const product = i.factors.reduce((a, f) => a * (f.kind === 'percent' ? f.value / 100 : f.value), 1);
  const out = (x: number) => (money ? fmtUsd(x) : fmtNum(x));
  // A price per month may be totalled for a year: any reading that multiplies out clears it. Not when the sum
  // already multiplies by 12 months: applying it twice would pass a total twelve times too big.
  const already = i.factors.some((f) => f.kind === 'count' && f.value === 12 && !f.noun);
  const readings = i.monthly && !already ? [product, product * 12] : [product];
  const scaled = (f: (typeof i.factors)[number], end: 0 | 1) => (f.bound ? f.bound[end] : f.value) / (f.kind === 'percent' ? 100 : 1);
  const low = i.factors.reduce((a, f) => a * scaled(f, 0), 1);
  const high = i.factors.reduce((a, f) => a * scaled(f, 1), 1);
  const claim = i.claimedBound ?? [i.claimed, i.claimed];
  const off = readings.every((r) => relGap(...closest(claim, [(low * r) / product, (high * r) / product])) > REL_TOLERANCE);
  const gap = relGap(i.claimed, product);
  // One factor solved for by dividing the total by the rest. A monthly price with an undated total has two
  // readings, so nothing is solved; a bare 12 is the months in a year, not an input.
  const options: NeededOption[] =
    off && readings.length === 1 && product > 0
      ? i.factors.flatMap((f): NeededOption[] => {
          if (f.kind === 'count' && f.value === 12 && !f.noun) return [];
          const own = f.kind === 'percent' ? f.value / 100 : f.value;
          const value = (i.claimed * own) / product;
          if (f.kind === 'percent') return value <= 1 ? [{ value, unit: 'ratio', stated: own, lead: 'a share of ' }] : [];
          return f.kind === 'currency' ? [{ value, unit: 'money', stated: own, tail: ' as the price' }] : [{ value, unit: 'count', stated: own, countOf: own, tail: ' {noun}' }];
        })
      : [];
  return {
    ...withNeeded(options.length ? [{ claim: `the ${out(i.claimed)} written on the slide`, options }] : []),
    tool: 'written_product',
    verdict: off ? 'inconsistent' : 'consistent',
    working: [`${i.factors.map(show).join(' × ')} = ${out(product)}; the slide says ${out(i.claimed)}`],
    result: { product },
    implied: off ? [{ key: 'written_product', label: 'What the slide’s own multiplication gives', value: product, unit: money ? 'money' : 'count', deckValue: i.claimed }] : [],
    explanation: off ? `The slide's own multiplication gives ${out(product)}, not ${out(i.claimed)} (${fmtPct(gap)} off).` : `The written multiplication holds (${out(product)}).`,
    gap,
  };
}

// ---- runway ----

export interface RunwayInput {
  cash: number;
  monthlyNetBurn: number;
  claimedMonths: number;
  /** Keys: cash, monthlyNetBurn (as a positive burn), claimedMonths. */
  bounds?: Bounds;
}

export function runway(i: RunwayInput): ToolResult {
  const burn = Math.abs(i.monthlyNetBurn);
  if (!(i.cash > 0) || !(burn > 0) || !(i.claimedMonths > 0)) {
    return unverifiable('runway', 'Needs positive cash, monthly net burn and claimed runway.');
  }
  const months = i.cash / burn;
  const neededBurn = i.cash / i.claimedMonths;
  const working = [`runway = ${fmtUsd(i.cash)} ÷ ${fmtUsd(burn)}/month = ${months.toFixed(1)} months`];
  const implied: Implied[] = [{ key: 'implied_monthly_burn', label: `Monthly burn that ${i.claimedMonths} months of runway needs`, value: neededBurn, unit: 'money', deckValue: burn }];
  const cash = at(i.bounds, 'cash', i.cash);
  const burnRange = at(i.bounds, 'monthlyNetBurn', burn);
  const claim = at(i.bounds, 'claimedMonths', i.claimedMonths);
  const [c, k] = closest(claim, [cash[0] / burnRange[1], cash[1] / burnRange[0]]);
  const apart = Math.abs(c - k) > RUNWAY_TOLERANCE_MONTHS && relGap(c, k) > REL_TOLERANCE;
  // Only a runway claimed longer than the money lasts is wrong: a shorter one is the founder being careful.
  const off = apart && c > k;
  return {
    tool: 'runway',
    verdict: off ? 'inconsistent' : 'consistent',
    working,
    result: { months },
    implied,
    explanation: off
      ? `The deck claims ${quantifier(claim)}${i.claimedMonths} months; ${fmtUsd(i.cash)} at ${fmtUsd(burn)}/month lasts ${months.toFixed(1)}. The claim needs burn of ${fmtUsd(neededBurn)}/month.`
      : apart
        ? `Runway is ${months.toFixed(1)} months, longer than the ${i.claimedMonths} claimed: a cautious figure.`
        : `Runway of ${months.toFixed(1)} months agrees with the claim.`,
    gap: relGap(i.claimedMonths, months),
    ...(off
      ? withNeeded([
          {
            claim: `${i.claimedMonths} months of runway`,
            options: [
              { value: neededBurn, unit: 'money' as const, stated: burn, tail: ' of monthly net burn' },
              { value: i.claimedMonths * burn, unit: 'money' as const, stated: i.cash, tail: ' of cash' },
            ],
          },
        ])
      : {}),
  };
}

// ---- revenue_math ----

export interface RevenueInput {
  mrr?: number | null;
  arr?: number | null;
  users?: number | null;
  /** Paying share of users, as a fraction. */
  conversion?: number | null;
  /** Price per paying user per month. */
  priceMonthly?: number | null;
  /** Claimed monthly revenue for the users × conversion × price check. */
  claimedMonthlyRevenue?: number | null;
  /** Keys: mrr, arr, users, conversion, priceMonthly, claimedMonthlyRevenue. */
  bounds?: Bounds;
}

export function revenueMath(i: RevenueInput): ToolResult {
  const working: string[] = [];
  const result: Record<string, number> = {};
  const implied: Implied[] = [];
  const problems: string[] = [];
  let checked = false;
  let gap: number | undefined;
  const needed: Needed[] = [];

  if (i.mrr != null && i.arr != null && i.mrr > 0 && i.arr > 0) {
    checked = true;
    const annual = i.mrr * 12;
    const mrr = at(i.bounds, 'mrr', i.mrr);
    const arr = at(i.bounds, 'arr', i.arr);
    const g = relGap(...closest(arr, [mrr[0] * 12, mrr[1] * 12]));
    gap = g;
    working.push(`MRR × 12 = ${fmtUsd(i.mrr)} × 12 = ${fmtUsd(annual)}; ARR stated ${fmtUsd(i.arr)} (${fmtPct(g)} apart)`);
    result.mrrTimes12 = annual;
    if (g > CONSISTENCY_BAND) implied.push({ key: 'arr_from_mrr', label: 'ARR that MRR × 12 gives', value: annual, unit: 'money', deckValue: i.arr });
    if (g > CONSISTENCY_BAND) needed.push({ claim: `the ${fmtUsd(i.arr)} ARR`, options: [{ value: i.arr / 12, unit: 'money', stated: i.mrr, tail: ' of MRR' }] });
    if (g > CONSISTENCY_BAND) problems.push(`ARR ${quantifier(arr)}${fmtUsd(i.arr)} and MRR ${fmtUsd(i.mrr)} (× 12 = ${fmtUsd(annual)}) disagree by ${fmtPct(g)}.`);
  }
  if (i.users != null && i.conversion != null && i.priceMonthly != null && i.claimedMonthlyRevenue != null) {
    checked = true;
    const computed = i.users * i.conversion * i.priceMonthly;
    const [u, v, p] = [at(i.bounds, 'users', i.users), at(i.bounds, 'conversion', i.conversion), at(i.bounds, 'priceMonthly', i.priceMonthly)];
    const g = relGap(...closest(at(i.bounds, 'claimedMonthlyRevenue', i.claimedMonthlyRevenue), [u[0] * v[0] * p[0], u[1] * v[1] * p[1]]));
    gap = Math.max(gap ?? 0, g);
    working.push(`users × conversion × price = ${fmtNum(i.users)} × ${fmtPct(i.conversion)} × ${fmtUsd(i.priceMonthly)} = ${fmtUsd(computed)}/month`);
    result.computedMonthlyRevenue = computed;
    implied.push({
      key: 'implied_conversion',
      label: 'Paying conversion the claimed revenue needs',
      value: i.claimedMonthlyRevenue / (i.users * i.priceMonthly),
      unit: 'ratio',
      deckValue: i.conversion,
    });
    const { users, conversion: conv, priceMonthly: price, claimedMonthlyRevenue: claimed } = i;
    if (g > REL_TOLERANCE && users > 0 && conv > 0 && price > 0) {
      const conversionNeeded = claimed / (users * price);
      needed.push({
        claim: `${fmtUsd(claimed)} of monthly revenue`,
        options: [
          { value: claimed / (conv * price), unit: 'count', stated: users, countOf: users, tail: ' {noun}' },
          ...(conversionNeeded <= 1 ? [{ value: conversionNeeded, unit: 'ratio' as const, stated: conv, lead: 'a paying conversion of ' }] : []),
          { value: claimed / (users * conv), unit: 'money', stated: price, tail: ' a month from each paying user' },
        ],
      });
    }
    if (g > REL_TOLERANCE) problems.push(`Users × conversion × price gives ${fmtUsd(computed)}/month, not the claimed ${fmtUsd(i.claimedMonthlyRevenue)}.`);
  }
  if (!checked) return unverifiable('revenue_math', 'Needs MRR and ARR, or users, conversion, price and claimed revenue.');
  return {
    tool: 'revenue_math',
    verdict: problems.length ? 'inconsistent' : 'consistent',
    working,
    result,
    implied,
    explanation: problems.length ? problems.join(' ') : 'The revenue figures agree.',
    ...(gap !== undefined ? { gap } : {}),
    ...withNeeded(needed),
  };
}

// ---- share_sum ----

export interface ShareSumInput {
  label: string;
  /** Shares as fractions (0.4 for 40%). */
  parts: number[];
  /** "under 5%": one interval per part, in order. */
  partBounds?: Interval[];
}

export function shareSum(i: ShareSumInput): ToolResult {
  if (i.parts.length < 2) return unverifiable('share_sum', 'Needs at least two shares.');
  const sum = i.parts.reduce((a, b) => a + b, 0);
  const working = [`${i.parts.map((p) => fmtPct(p, 1)).join(' + ')} = ${fmtPct(sum, 1)}`];
  const whole = i.parts.every((p) => Math.abs(p * 100 - Math.round(p * 100)) < 1e-6);
  const slack = whole ? Math.min(i.parts.length * SHARE_SUM_TOLERANCE_PP, SHARE_ROUNDING_MAX_PP) : SHARE_SUM_TOLERANCE_PP;
  const range = i.parts.reduce<[number, number]>((a, p, k) => [a[0] + (i.partBounds?.[k]?.[0] ?? p), a[1] + (i.partBounds?.[k]?.[1] ?? p)], [0, 0]);
  const off = Math.abs(sum - 1) > slack + 1e-9 && !(range[0] <= 1 + slack && range[1] >= 1 - slack);
  return {
    tool: 'share_sum',
    verdict: off ? 'inconsistent' : 'consistent',
    working,
    result: { sum },
    implied: [],
    explanation: off
      ? `${i.label} sums to ${fmtPct(sum, 1)}, not 100%.`
      : Math.abs(sum - 1) > SHARE_SUM_TOLERANCE_PP
        ? `${i.label} sums to ${fmtPct(sum, 1)}, within the rounding of its shares.`
        : `${i.label} sums to 100%.`,
    gap: Math.abs(sum - 1),
  };
}

// ---- projection_shape ----

export interface ProjectionInput {
  /** Yearly values in order, first = latest actual or first forecast year. */
  values: number[];
  labels?: string[];
}

export function projectionShape(i: ProjectionInput): ToolResult {
  const v = i.values;
  if (v.length < 3 || v.some((x) => !(x > 0))) return unverifiable('projection_shape', 'Needs at least three positive yearly values.');
  const multiples = v.slice(1).map((x, k) => x / v[k]!);
  const labels = i.labels ?? v.map((_, k) => `Y${k + 1}`);
  const working = multiples.map((m, k) => `${labels[k + 1]} ÷ ${labels[k]} = ${fmtNum(v[k + 1]!)} ÷ ${fmtNum(v[k]!)} = ${m.toFixed(2)}×`);
  const cagr = (v.at(-1)! / v[0]!) ** (1 / (v.length - 1)) - 1;
  const implied: Implied[] = [{ key: 'implied_cagr', label: 'Yearly growth the forecast needs, sustained', value: cagr, unit: 'ratio' }];
  // The first jump (from a small base) is often large; judge the years after it.
  const later = multiples.slice(1);
  const worst = Math.max(...later);
  const aggressive = worst > PROJECTION_MAX_YOY;
  return {
    tool: 'projection_shape',
    verdict: aggressive ? 'aggressive' : 'consistent',
    working,
    result: { cagr, maxLaterMultiple: worst },
    implied,
    explanation: aggressive
      ? `After the first year the forecast still grows ${worst.toFixed(1)}× in a year (above ${PROJECTION_MAX_YOY}×): a hockey stick that needs evidence.`
      : `Year-over-year growth stays at or below ${PROJECTION_MAX_YOY}× after the first year.`,
  };
}

function unverifiable(tool: ToolName, explanation: string): ToolResult {
  return { tool, verdict: 'unverifiable', working: [], result: {}, implied: [], explanation };
}
