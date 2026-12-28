import type { VerifiedClaim } from '../schema/claim';
import type { Finding } from '../schema/finding';
import { fmtUsd, REL_TOLERANCE } from '../tools/calculators';
import { normaliseClaim } from '../verify/normalise';
import { valuesClose } from '../verify/quote';
import { burnMonths, moneySign, monthsPerUnit } from '../verify/units';
import type { AnswerFigure } from './figures';

/**
 * "What would your number do?" Code puts a founder's new figure in place of the deck's closest input and runs
 * the same sum again. No model is involved, and nothing here changes a verdict: it only says whether the
 * number would close the gap if it were true.
 */

const MONEY = new Set(['usd', 'eur', 'gbp']);
/** A figure replaces an input only when the two are within this factor of each other. */
const NEAR = 3;

interface Input {
  value: number;
  unit: VerifiedClaim['unit'];
  raw: string;
}

/** A quarterly burn counts a third a month; a runway of "2 years" is 24 months. */
function perMonth(c: VerifiedClaim): number {
  if ((c.metric !== 'burn_monthly' && c.metric !== 'runway_months') || !c.quote) return 1;
  const t = normaliseClaim(c);
  if (!t) return 1;
  if (c.metric === 'burn_monthly') return 1 / (burnMonths(c, t) ?? 1);
  return c.metric === 'runway_months' ? (monthsPerUnit(c, t.unit) ?? 1) : 1;
}

function inputsOf(finding: Finding, claims: VerifiedClaim[], money: (v: number) => string): Array<Input & { metric: string }> {
  return finding.claimIds.flatMap((id) => {
    const c = claims.find((x) => x.id === id);
    if (!c || c.value === null || !(c.value > 0) || c.verification?.scale === null) return [];
    const value = c.value * (c.verification?.scale ?? 1) * perMonth(c); // a table cell at its true size
    const raw = MONEY.has(c.unit) ? money(value) : c.unit === 'percent' ? `${value}%` : value.toLocaleString('en-US');
    return [{ value, unit: c.unit, metric: c.metric, raw }];
  });
}

/** Money for money, a share for a share, a plain count for a count. */
function sameSort(figure: AnswerFigure, input: Input): boolean {
  if (/%/.test(figure.raw)) return input.unit === 'percent';
  if (/[$€£]/.test(figure.raw)) return MONEY.has(input.unit);
  return input.unit === 'count';
}

function closest<T extends Input>(figure: AnswerFigure, inputs: T[]): T | undefined {
  return inputs
    .filter((i) => sameSort(figure, i) && !valuesClose(i.value, figure.value, 0.01))
    .map((i) => ({ i, off: Math.abs(Math.log(i.value / figure.value)) }))
    .filter((x) => x.off <= Math.log(NEAR))
    .sort((a, b) => a.off - b.off)[0]?.i;
}

const within = (a: number, b: number) => Math.abs(a - b) / Math.abs(b) <= REL_TOLERANCE;

/** One sentence per new figure that code can run through the finding's own sum. */
export function whatIf(finding: Finding, claims: VerifiedClaim[], figures: AnswerFigure[]): string[] {
  const cited = claims.filter((c) => finding.claimIds.includes(c.id));
  const sign = moneySign(cited.map((c) => c.quote ?? '').join(' '), cited.map((c) => c.unit));
  const written = (v: number) => fmtUsd(v).replace('$', sign);
  const inputs = inputsOf(finding, claims, written);
  const out: string[] = [];
  for (const f of figures) {
    if (f.status === 'on_slides' || !f.material || !(f.value > 0)) continue;

    // A sum the slide writes out: scale its own product by the replaced factor.
    const product = finding.implied.find((i) => (i.key === 'implied_market' || i.key === 'written_product') && i.deckValue !== undefined);
    if (product) {
      const claimed = product.deckValue!;
      const old = closest(f, inputs.filter((i) => !valuesClose(i.value, claimed, 0.001)));
      if (!old) continue;
      const next = (product.value * f.value) / old.value;
      out.push(
        within(next, claimed)
          ? `With ${f.raw} in place of ${old.raw}, the slide’s sum gives ${written(next)}, which matches its ${written(claimed)}.`
          : `With ${f.raw} in place of ${old.raw}, the slide’s sum gives ${written(next)}, still not its ${written(claimed)}.`,
      );
      continue;
    }

    if (finding.category === 'runway') {
      const money = inputs.filter((i) => i.metric === 'burn_monthly' || i.metric === 'cash');
      const old = closest(f, money);
      const cash = inputs.find((i) => i.metric === 'cash');
      const burn = inputs.find((i) => i.metric === 'burn_monthly');
      const claimed = inputs.find((i) => i.metric === 'runway_months');
      if (!old || !cash || !burn || !claimed) continue;
      const months = old.metric === 'cash' ? f.value / burn.value : cash.value / f.value;
      out.push(
        within(months, claimed.value)
          ? `With ${f.raw} in place of ${old.raw}, the cash lasts ${months.toFixed(1)} months, which matches the slide’s ${claimed.value}.`
          : `With ${f.raw} in place of ${old.raw}, the cash lasts ${months.toFixed(1)} months, still not the slide’s ${claimed.value}.`,
      );
    }
  }
  return out;
}
