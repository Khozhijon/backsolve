import type { VerifiedClaim } from '../schema/claim';
import type { Finding } from '../schema/finding';
import type { NeededOption } from '../tools/calculators';
import { isBounded } from '../verify/bounds';
import { normaliseClaim } from '../verify/normalise';
import { valuesClose } from '../verify/quote';
import { spotNumbers } from '../verify/spotter';

/**
 * The last word on "what would have to be true". It stays only on a finding that is serious and grounded, with
 * every cited figure exact: nothing for "to check", a picture, a range or a rounded-off "~" / "10K+" figure.
 * Code also names what is counted and tells money from counts, from the deck's own quotes.
 */
export function settleNeeded(f: Finding, claims: VerifiedClaim[]): Finding {
  if (!f.needed) return f;
  const cited = claims.filter((c) => f.claimIds.includes(c.id));
  const worded = (c: VerifiedClaim) => {
    const t = normaliseClaim(c);
    return Boolean(t && isBounded(t));
  };
  const loose = (c: VerifiedClaim) => c.verification.status === 'visual' || worded(c) || spotNumbers(0, c.quote).some((s) => s.approx || s.plus || s.rangeWith !== undefined);
  if (f.severity !== 'high' || !f.grounded || cited.some(loose)) {
    const rest = { ...f };
    delete rest.needed;
    return rest;
  }
  return { ...f, needed: f.needed.map((n) => ({ ...n, options: n.options.map((o) => settle(o, cited)) })) };
}

function settle(o: NeededOption, cited: VerifiedClaim[]): NeededOption {
  const unit = o.unit !== 'amount' ? o.unit : cited.some((c) => ['usd', 'eur', 'gbp'].includes(c.unit) && valuesClose(normaliseClaim(c)?.value ?? NaN, o.stated)) ? 'money' : 'count';
  const noun = o.countOf === undefined ? undefined : (countNoun(cited.map((c) => c.quote), o.countOf) ?? 'customers');
  return { ...o, unit, ...(noun && o.tail ? { tail: o.tail.replace('{noun}', noun) } : {}) };
}

/** Words that end the phrase naming what is counted ("restaurants in the US"). */
const PHRASE_END = /^(?:in|of|at|with|that|across|on|for|to|who|and|or|by|per|from|is|are|as|has|pays?|times|x)$/i;

/** "214,000 independent restaurants" → "restaurants": the last plural in the words right after the count. */
export function countNoun(quotes: string[], count: number): string | undefined {
  for (const quote of quotes) {
    for (const s of spotNumbers(0, quote)) {
      if (s.kind !== 'count' || !valuesClose(s.value, count)) continue;
      const after = /^(?:[ \t]+[A-Za-z][A-Za-z-]*)+/.exec(quote.slice(s.end))?.[0].trim().split(/\s+/) ?? [];
      const end = after.findIndex((w) => PHRASE_END.test(w));
      const phrase = after.slice(0, end < 0 ? after.length : end);
      const noun = phrase.reverse().find((w) => /^[a-z-]*[a-rt-z]s$/.test(w) && !/^(?:months|years|weeks|days)$/.test(w));
      if (noun) return noun;
    }
  }
  return undefined;
}
