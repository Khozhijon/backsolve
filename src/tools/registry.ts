import { z } from 'zod';
import type { ToolDecl } from '../engine/types';
import {
  bottomUpMarket,
  growthRate,
  marketFunnel,
  projectionShape,
  revenueMath,
  runway,
  shareSum,
  unitEconomics,
  type ToolName,
  type ToolResult,
} from './calculators';

/**
 * The calculators as model-callable tools: one zod schema (validates what the
 * model sends), one declaration (what the model sees), one function each.
 * Rates are fractions in every tool (4% → 0.04).
 */

/** `written_product` is code-only: it reads the slide itself, so the model cannot call it. */
export type ModelTool = Exclude<ToolName, 'written_product'>;

const num = z.number().finite();
const optNum = num.nullable().optional();
const rate = 'a fraction, e.g. 4% → 0.04';

interface Entry<S extends z.ZodTypeAny> {
  schema: S;
  decl: ToolDecl;
  run: (input: z.infer<S>) => ToolResult;
  /** Argument names that are structure (counts of periods, frequency), not figures from the deck. */
  structural: string[];
}

function entry<S extends z.ZodTypeAny>(e: Entry<S>): Entry<S> {
  return e;
}

const p = (type: string, description: string, extra: Record<string, unknown> = {}) => ({ type, description, ...extra });

export const TOOLS = {
  growth_rate: entry({
    schema: z.object({ start: num, end: num, periods: num.positive(), periodUnit: z.enum(['year', 'month']), claimedRate: optNum, claimedMultiple: optNum }),
    structural: ['periods', 'periodUnit'],
    run: growthRate,
    decl: {
      name: 'growth_rate',
      description: 'Recompute compound growth between two values and compare it with a claimed growth rate or multiple.',
      parameters: {
        type: 'object',
        properties: {
          start: p('number', 'Value at the start'),
          end: p('number', 'Value at the end'),
          periods: p('number', 'Number of periods between start and end'),
          periodUnit: p('string', 'Period unit', { enum: ['year', 'month'] }),
          claimedRate: p('number', `Claimed growth per period, ${rate}`, { nullable: true }),
          claimedMultiple: p('number', 'Claimed overall multiple, e.g. 3 for "3x"', { nullable: true }),
        },
        required: ['start', 'end', 'periods', 'periodUnit'],
      },
    },
  }),
  market_funnel: entry({
    schema: z.object({ tam: optNum, sam: optNum, som: optNum, years: optNum }),
    structural: ['years'],
    run: marketFunnel,
    decl: {
      name: 'market_funnel',
      description: 'Check TAM ≥ SAM ≥ SOM and how large a share of SAM the SOM is.',
      parameters: {
        type: 'object',
        properties: {
          tam: p('number', 'TAM in money', { nullable: true }),
          sam: p('number', 'SAM in money', { nullable: true }),
          som: p('number', 'SOM in money', { nullable: true }),
          years: p('number', 'Years until the SOM is reached, if stated', { nullable: true }),
        },
      },
    },
  }),
  bottom_up_market: entry({
    schema: z.object({ customers: num, price: num, perYear: num.positive(), claimedMarket: num, explicitProduct: z.boolean().nullable().optional() }),
    structural: ['perYear', 'explicitProduct'],
    run: bottomUpMarket,
    decl: {
      name: 'bottom_up_market',
      description: 'Recompute a market size as customers × price × purchases per year and compare it with the claimed size.',
      parameters: {
        type: 'object',
        properties: {
          customers: p('number', 'Number of customers in the market'),
          price: p('number', 'Price per purchase or per billing period'),
          perYear: p('number', 'Purchases per year per customer (12 for monthly billing, 1 for annual)'),
          claimedMarket: p('number', 'Market size the deck claims'),
          explicitProduct: p('boolean', 'true when the slide itself writes the multiplication out (then it must match closely)', { nullable: true }),
        },
        required: ['customers', 'price', 'perYear', 'claimedMarket'],
      },
    },
  }),
  unit_economics: entry({
    schema: z.object({
      arpuMonthly: optNum,
      revenueAnnual: optNum,
      grossMargin: optNum,
      churnMonthly: optNum,
      churnAnnual: optNum,
      cac: optNum,
      claimedLtv: optNum,
      claimedLtvCac: optNum,
      claimedPaybackMonths: optNum,
    }),
    structural: [],
    run: unitEconomics,
    decl: {
      name: 'unit_economics',
      description: 'Recompute LTV = revenue per customer × gross margin ÷ churn, LTV:CAC and CAC payback, and compare with claimed values. Give one pair, as the deck states it: arpuMonthly with churnMonthly, or revenueAnnual with churnAnnual. Never convert a period yourself.',
      parameters: {
        type: 'object',
        properties: {
          arpuMonthly: p('number', 'Average revenue per customer per month', { nullable: true }),
          revenueAnnual: p('number', 'Annual contract value or annual revenue per customer', { nullable: true }),
          grossMargin: p('number', `Gross margin, ${rate}`, { nullable: true }),
          churnMonthly: p('number', `Monthly churn, ${rate}`, { nullable: true }),
          churnAnnual: p('number', `Annual churn, ${rate}`, { nullable: true }),
          cac: p('number', 'Customer acquisition cost', { nullable: true }),
          claimedLtv: p('number', 'LTV the deck claims', { nullable: true }),
          claimedLtvCac: p('number', 'LTV:CAC the deck claims, e.g. 6.4', { nullable: true }),
          claimedPaybackMonths: p('number', 'CAC payback in months the deck claims', { nullable: true }),
        },
      },
    },
  }),
  runway: entry({
    schema: z.object({ cash: num, monthlyNetBurn: num, claimedMonths: num }),
    structural: [],
    run: runway,
    decl: {
      name: 'runway',
      description: 'Recompute runway = cash ÷ monthly net burn and compare it with the claimed runway.',
      parameters: {
        type: 'object',
        properties: { cash: p('number', 'Cash on hand'), monthlyNetBurn: p('number', 'Net burn per month'), claimedMonths: p('number', 'Runway the deck claims, in months') },
        required: ['cash', 'monthlyNetBurn', 'claimedMonths'],
      },
    },
  }),
  revenue_math: entry({
    schema: z.object({ mrr: optNum, arr: optNum, users: optNum, conversion: optNum, priceMonthly: optNum, claimedMonthlyRevenue: optNum }),
    structural: [],
    run: revenueMath,
    decl: {
      name: 'revenue_math',
      description: 'Check ARR against MRR × 12, and/or users × paying conversion × monthly price against a claimed monthly revenue.',
      parameters: {
        type: 'object',
        properties: {
          mrr: p('number', 'Monthly recurring revenue', { nullable: true }),
          arr: p('number', 'Annual recurring revenue', { nullable: true }),
          users: p('number', 'Users or customers', { nullable: true }),
          conversion: p('number', `Paying share of users, ${rate}`, { nullable: true }),
          priceMonthly: p('number', 'Price per paying user per month', { nullable: true }),
          claimedMonthlyRevenue: p('number', 'Monthly revenue the deck claims for those users', { nullable: true }),
        },
      },
    },
  }),
  share_sum: entry({
    schema: z.object({ label: z.string().min(1).max(120), parts: z.array(num).min(2).max(20) }),
    structural: ['label'],
    run: shareSum,
    decl: {
      name: 'share_sum',
      description: 'Check that shares (use of funds, cap table, revenue mix) add up to 100%.',
      parameters: {
        type: 'object',
        properties: { label: p('string', 'What the shares are'), parts: p('array', `Each share, ${rate}`, { items: { type: 'number' } }) },
        required: ['label', 'parts'],
      },
    },
  }),
  projection_shape: entry({
    schema: z.object({ values: z.array(num).min(3).max(12), labels: z.array(z.string()).optional() }),
    structural: ['labels'],
    run: projectionShape,
    decl: {
      name: 'projection_shape',
      description: 'Check a yearly forecast for hockey-stick growth (year-over-year multiples after the first forecast year).',
      parameters: {
        type: 'object',
        properties: {
          values: p('array', 'Yearly values in order', { items: { type: 'number' } }),
          labels: p('array', 'Year labels in the same order', { items: { type: 'string' } }),
        },
        required: ['values'],
      },
    },
  }),
} satisfies Record<ModelTool, Entry<z.ZodTypeAny>>;

export const TOOL_NAMES = Object.keys(TOOLS) as ModelTool[];

export function isToolName(name: string): name is ModelTool {
  return Object.hasOwn(TOOLS, name);
}

export type ToolCallOutcome = { ok: true; result: ToolResult; input: Record<string, unknown> } | { ok: false; error: string };

/** Validates the model's arguments and runs the tool. Never throws. */
export function callTool(name: string, args: Record<string, unknown>): ToolCallOutcome {
  if (!isToolName(name)) return { ok: false, error: `Unknown tool "${name}". Available: ${TOOL_NAMES.join(', ')}.` };
  const e = TOOLS[name] as Entry<z.ZodTypeAny>;
  const parsed = e.schema.safeParse(args);
  if (!parsed.success) {
    return { ok: false, error: `Invalid arguments for ${name}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'args'} ${i.message}`).join('; ')}` };
  }
  try {
    return { ok: true, result: e.run(parsed.data), input: parsed.data as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `${name} failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function structuralArgs(name: ModelTool): string[] {
  return TOOLS[name].structural;
}
