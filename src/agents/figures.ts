import type { PageText } from '../ingest/types';
import type { VerifiedClaim } from '../schema/claim';
import type { Implied } from '../tools/calculators';
import { valuesClose } from '../verify/quote';
import { isMetricSpan, spotNumbers, type NumberSpan, type SpanKind } from '../verify/spotter';

/**
 * Where does a number come from? Code, not a model, answers it for every figure a founder types in a
 * rehearsal and every figure the Investor agent writes back: printed on a slide, computed by a calculator,
 * or from nowhere.
 */

/** Slack for a spoken, rounded figure: "$475M" for a computed 475,080,000. */
export const SPOKEN_TOLERANCE = 0.01;

export interface Known {
  value: number;
  kind: SpanKind;
  /** Slide it is printed on; undefined for a computed or quoted-back figure. */
  page?: number;
  raw: string;
}

export interface AnswerFigure {
  raw: string;
  value: number;
  status: 'on_slides' | 'computed' | 'new';
  /** Slides that print it. */
  pages: number[];
  /** For a new figure: the closest figure of the same sort on the slides the finding is about. */
  nearest?: { raw: string; page: number };
  /** Large enough, or specific enough, to matter to the argument. */
  material: boolean;
}

/**
 * Whether a figure as said can be the figure as known. One way only for money. `counted`: the words after it name
 * what was counted ("260,000 locations"), so it is no sum of money.
 */
function sameSort(said: SpanKind, known: SpanKind, counted = false): boolean {
  if (said === known) return true;
  // People drop the currency sign when they talk. A count on a slide is no backing for a sum of money:
  // "214,000 restaurants" does not put "$214K" on the slide.
  if (said === 'count' && known === 'currency') return !counted;
  return (said === 'multiple' && known === 'count') || (said === 'count' && known === 'multiple');
}

const THINGS =
  'customers?|clients?|users?|restaurants?|contracts?|pilots?|lois?|sites?|locations?|stores?|farms?|clinics?|schools?|dealers?|employees|people|engineers|cities|metros|states|countries|subscribers?|members?|seats?|units?|orders?|patients?|students?|teams?|companies|businesses|households?|merchants?|drivers?|hospitals?|accounts?|deals?|partners?|devices?|vehicles?|homes?|buildings?|shops?|developers?|downloads?|installs?';
/** A unit after a number that makes even a small one a figure. */
const MEASURED = new RegExp(String.raw`^\s*(?:[a-z-]+\s+){0,2}?(?:months?|years?|weeks?|${THINGS})\b`, 'i');
/** The number counts things: "260,000 locations", "ninety signed customers". Not "260K from customers". */
const COUNTED = new RegExp(String.raw`^\s*(?:(?!(?:from|of|in|per|a|an|the|to|for|with|by|on|at|across)\b)[a-z-]+\s+){0,2}?(?:${THINGS})\b`, 'i');

const SMALL = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES: Record<string, number> = { thousand: 1e3, million: 1e6, billion: 1e9 };
const NUMBER_WORD = `(?:${[...TENS, ...SMALL].join('|')}|hundred|thousand|million|billion)\\b`;
/** "two hundred sixty thousand", "half a million", "a quarter of a million", "twenty-five percent". */
const IN_WORDS = new RegExp(
  String.raw`\b(?:(?:(?:a\s+)?(?<part>half|quarter)(?:\s+of)?\s+a\s+)|(?:a\s+(?=hundred|thousand|million|billion)))?${NUMBER_WORD}(?:(?:\s+and\s+a\s+(?:half|quarter)\b)|(?:(?:\s+and\s+|[\s-]+)${NUMBER_WORD}))*`,
  'gi',
);

function wordValue(words: string, part: string | undefined): number {
  let total = 0;
  let current = 0;
  for (const w of words.toLowerCase().replace(/and a half/g, 'andhalf').replace(/and a quarter/g, 'andquarter').split(/[\s-]+/)) {
    if (SMALL.includes(w)) current += SMALL.indexOf(w);
    else if (TENS.includes(w)) current += 20 + 10 * TENS.indexOf(w);
    else if (w === 'andhalf') current += 0.5;
    else if (w === 'andquarter') current += 0.25;
    else if (w === 'hundred') current = (current || 1) * 100;
    else if (SCALES[w]) {
      total += (current || 1) * SCALES[w];
      current = 0;
    }
  }
  return (total + current) * (part === 'half' ? 0.5 : part === 'quarter' ? 0.25 : 1);
}

/** Figures written out in words. "One reason" is language, not a figure. */
function spokenNumbers(page: number, text: string): NumberSpan[] {
  return [...text.matchAll(IN_WORDS)].flatMap((m): NumberSpan[] => {
    const part = m.groups?.part?.toLowerCase();
    const said = m[0];
    const value = wordValue(part ? said.slice(said.toLowerCase().lastIndexOf(' a ') + 3) : said, part);
    const end = m.index + said.length;
    const rest = text.slice(end);
    const percent = /^\s*(?:percent\b|per cent\b)/i.test(rest);
    const money = /^\s*(?:dollars|euros|pounds)\b/i.test(rest);
    // Small ones are figures only where they count something directly ("three pilots").
    if (value < 10 && !percent && !money && !(value > 1 && COUNTED.test(rest))) return [];
    return [{ page, start: m.index, end, raw: said, kind: percent ? 'percent' : money ? 'currency' : 'count', value, approx: false, plus: false }];
  });
}

/** Figures in digits and in words, in reading order. */
const allFigures = (page: number, text: string): NumberSpan[] => {
  const digits = spotNumbers(page, text).filter(isMetricSpan);
  const words = spokenNumbers(page, text).filter((w) => !digits.some((d) => w.start < d.end && d.start < w.end));
  return [...digits, ...words].sort((a, b) => a.start - b.start);
};

/** "slide 4", "slides 3 and 6", "p. 10" are places, not figures. */
function withoutSlideRefs(text: string): string {
  return text.replace(/\b(?:slides?|pages?|pp?\.)\s*\d+(?:\s*(?:,|and|&|-|–)\s*\d+)*/gi, ' ');
}

export function figuresIn(text: string): NumberSpan[] {
  return allFigures(0, withoutSlideRefs(text));
}

/** Every figure printed on the slides, plus the verified values read from pictures. */
export function deckFigures(pages: PageText[], claims: VerifiedClaim[]): Known[] {
  const out: Known[] = [];
  for (const p of pages) {
    for (const s of allFigures(p.page, p.text)) out.push({ value: s.value, kind: s.kind, page: p.page, raw: s.raw });
  }
  for (const c of claims) {
    if (c.value === null || c.verification.status === 'rejected') continue;
    const kind: SpanKind = c.unit === 'percent' ? 'percent' : c.unit === 'multiple' ? 'multiple' : c.unit === 'usd' || c.unit === 'eur' || c.unit === 'gbp' ? 'currency' : 'count';
    out.push({ value: c.value, kind, page: c.verification.page, raw: c.quote });
    // A table cell is also known at its true size ("$ in thousands").
    if (c.verification.scale) out.push({ value: c.value * c.verification.scale, kind, page: c.verification.page, raw: c.quote });
  }
  return out;
}

/** A calculator's implied values as figures: a ratio can be said as a percent. */
export function impliedFigures(implied: Array<Pick<Implied, 'value' | 'unit'>>): Known[] {
  return implied.flatMap((i): Known[] => {
    if (!Number.isFinite(i.value)) return [];
    const raw = String(i.value);
    if (i.unit === 'ratio') return [{ value: i.value * 100, kind: 'percent', raw }];
    if (i.unit === 'multiple') return [{ value: i.value, kind: 'multiple', raw }];
    return [{ value: i.value, kind: i.unit === 'money' ? 'currency' : 'count', raw }];
  });
}

export function textFigures(...texts: string[]): Known[] {
  return texts.flatMap((t) => figuresIn(t).map((s) => ({ value: s.value, kind: s.kind, raw: s.raw })));
}

const matches = (s: Pick<NumberSpan, 'value' | 'kind'>, known: Known[], counted: boolean) => known.filter((k) => sameSort(s.kind, k.kind, counted) && valuesClose(k.value, s.value, SPOKEN_TOLERANCE));

/** Sorts each figure of the founder's answer: on a slide, computed from the deck, or new. */
export function checkAnswerFigures(answer: string, deck: Known[], computed: Known[], findingPages: number[]): AnswerFigure[] {
  const seen = new Set<string>();
  const out: AnswerFigure[] = [];
  const said = withoutSlideRefs(answer);
  for (const s of figuresIn(answer)) {
    const key = `${s.kind}:${s.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const counted = COUNTED.test(said.slice(s.end));
    const printed = matches(s, deck, counted);
    const pages = [...new Set(printed.map((k) => k.page!))].sort((a, b) => a - b);
    const status = printed.length > 0 ? 'on_slides' : matches(s, computed, counted).length > 0 ? 'computed' : 'new';
    // "90 signed customers" and "18 months" are claims about the business; "2 reasons" is language.
    const material = s.kind !== 'count' || Math.abs(s.value) >= 100 || MEASURED.test(said.slice(s.end));
    const figure: AnswerFigure = { raw: s.raw, value: s.value, status, pages, material };
    if (status === 'new' && s.value > 0) {
      const near = deck
        .filter((k) => k.page !== undefined && findingPages.includes(k.page) && (sameSort(s.kind, k.kind) || sameSort(k.kind, s.kind)) && k.value > 0)
        .map((k) => ({ k, off: Math.abs(Math.log(k.value / s.value)) }))
        .filter((x) => x.off <= Math.log(3))
        .sort((a, b) => a.off - b.off)[0];
      if (near) figure.nearest = { raw: near.k.raw, page: near.k.page! };
    }
    out.push(figure);
  }
  return out;
}

/**
 * Figures in the Investor's own words that nothing backs: not on a slide, not from a calculator, not said by
 * the founder. Small plain counts ("two reasons", "12 months") are language, not data.
 */
export function inventedFigures(text: string, known: Known[]): string[] {
  const said = withoutSlideRefs(text);
  return figuresIn(text)
    .filter((s) => !(s.kind === 'count' && Math.abs(s.value) <= 24))
    .filter((s) => matches(s, known, COUNTED.test(said.slice(s.end))).length === 0)
    .map((s) => s.raw);
}
