/**
 * Number spotter (code, no model): finds every numeric span on a page with
 * its character range. Reader claims are mapped onto these spans; spans with
 * no claim give the coverage line "N of M numbers read".
 */

export type SpanKind =
  | 'currency' // $1.2M, €40K
  | 'percent' // 42%, ~4.5 %
  | 'multiple' // 3x, 9.1×
  | 'count' // 1,200 customers, 12 months
  | 'year' // 2026 (not a metric; excluded from coverage)
  | 'period'; // FY25, Q3, H2 (not a metric; excluded from coverage)

export interface NumberSpan {
  page: number;
  start: number;
  end: number;
  raw: string;
  kind: SpanKind;
  /** Value in base units: $1.2M → 1_200_000; 42% → 42; 3x → 3. FY25 → 2025, Q3 → 3. */
  value: number;
  currency?: '$' | '€' | '£';
  /** "~", "≈", "about", "approx." before the number. */
  approx: boolean;
  /** "+" after the number ("10K+ users"). */
  plus: boolean;
  /** The starting figure of a change ("grew from $1M …"): history, not the current figure. */
  before?: boolean;
  /** Set on both ends of a range "$10–20M": the other end's index in the page's span list. */
  rangeWith?: number;
}

const SCALE: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  m: 1e6,
  mm: 1e6,
  mn: 1e6,
  million: 1e6,
  b: 1e9,
  bn: 1e9,
  billion: 1e9,
  t: 1e12,
  tn: 1e12,
  trillion: 1e12,
};

// One numeric token with optional prefix/suffix. Kept as one regex so offsets are exact.
// Grouped forms first: "1,200,000", "1.200.000", then a decimal comma ("2,5B", "€4,8"), which is only read as
// one where money or a scale says so ("packs of 4,8 or 12" stays two numbers).
const NUM = [
  String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?`,
  String.raw`\d{1,3}(?:\.\d{3}){2,}(?:,\d{1,2})?`,
  String.raw`\d{1,3}(?:\.\d{3})+,\d{1,2}(?!\d)`,
  String.raw`(?<=[$€£]\s?)\d{1,3},\d{1,2}(?![\d,])`,
  String.raw`\d{1,3},\d{1,2}(?=\s?(?:[€%]|(?:[KkMmBb]|MM|mm|bn|Bn|BN|mn|Mn|MN|tn)(?![A-Za-z])|(?:million|billion)\b))`,
  String.raw`\d+(?:\.\d+)?`,
].join('|');
const NUMBER_RE = new RegExp(
  [
    String.raw`(?<approx>~\s?|≈\s?|\babout\s+|\bapprox\.?\s*|\baround\s+)?(?<sign>[-−])?(?<cur>[$€£])?\s?(?<num>${NUM})`,
    // "$4 B", "$1.2 bn": a spaced abbreviation, which counts only beside a currency sign ("5 M&A deals" is not one).
    String.raw`(?<scale>\s?(?:thousand|million|billion|trillion)\b|(?:[KkMmBbTt]|MM|mm|bn|Bn|BN|mn|Mn|MN|tn|Tn|TN)(?![A-Za-z])|\s(?:BN|bn|Bn|mn|Mn|MN|MM|tn|TN|[BMK])(?![A-Za-z0-9&/-]))?`,
    String.raw`(?<plus>\+)?(?<suffix>\s?%|\s?(?:x|X)(?![A-Za-z])\+?|\s?×\+?)?`,
  ].join(''),
  'g',
);

/** "1.200.000" → 1200000, "2,5" → 2.5, "1,200.50" → 1200.5. A lone "1.200" is thousands only for euros. */
export function parseNumber(numStr: string, euros = false): number {
  if (/^\d{1,3}(?:(?:\.\d{3}){2,}(?:,\d{1,2})?|(?:\.\d{3})+,\d{1,2})$/.test(numStr)) return Number(numStr.replace(/\./g, '').replace(',', '.'));
  if (/^\d{1,3},\d{1,2}$/.test(numStr)) return Number(numStr.replace(',', '.'));
  if (euros && /^\d{1,3}\.\d{3}$/.test(numStr)) return Number(numStr.replace('.', ''));
  return Number(numStr.replace(/,/g, ''));
}

const PERIOD_RE = /\b(?:FY|CY)\s?'?(\d{2}|\d{4})\b|\b([QH])([1-4])\b/g;

export function spotNumbers(page: number, text: string): NumberSpan[] {
  const spans: NumberSpan[] = [];
  const taken: Array<[number, number]> = [];

  // Periods first, so "FY25" or "Q3" is never read as a number.
  for (const m of text.matchAll(PERIOD_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    const year = m[1];
    const value = year !== undefined ? (year.length === 2 ? 2000 + Number(year) : Number(year)) : Number(m[3]);
    spans.push({ page, start, end, raw: m[0], kind: 'period', value, approx: false, plus: false });
    taken.push([start, end]);
  }

  for (const m of text.matchAll(NUMBER_RE)) {
    const g = m.groups ?? {};
    const numStr = g.num!;
    let start = m.index;
    let end = start + m[0].length;
    // Trim trailing whitespace that an optional group may have eaten.
    while (end > start && /\s/.test(text[end - 1]!)) end--;
    // Leading approx words are part of the span; plain leading spaces are not.
    while (start < end && /\s/.test(text[start]!)) start++;

    // A dash glued to a word or number ("60-70%", "COVID-19"), or after a number
    // across a space ("60 - 70%"), is a separator. "burn -$120K" is a minus.
    let negative = g.sign !== undefined;
    if (negative && !g.approx) {
      const glued = text[start - 1] ?? '';
      const prevNonSpace = text.slice(0, start).trimEnd().slice(-1);
      if (/[\dA-Za-z%)]/.test(glued) || /[\d%)]/.test(prevNonSpace)) {
        negative = false;
        start += text.slice(start).indexOf(g.sign!) + 1;
        while (start < end && /\s/.test(text[start]!)) start++;
      }
    }
    if (taken.some(([a, b]) => start < b && end > a)) continue;
    // Glued to a letter on the left ("B2B", "COVID-19" is fine, "H100" not a metric): skip.
    const numStart = text.indexOf(numStr, m.index);
    const before = text[numStart - 1 - (g.cur ? 1 : 0)];
    if (before && /[A-Za-z]/.test(before) && !g.cur) continue;
    // Glued to a letter on the right without a known scale/suffix ("3D", "5G"): skip.
    const after = text[end];
    if (after && /[A-Za-z]/.test(after) && !g.scale && !g.suffix) continue;

    // "1.200.000 €" and "4,5 M€": the sign after the figure.
    const trailing = !g.cur && !g.suffix && /^\s?€(?!\s?\d)/.exec(text.slice(end))?.[0];
    if (trailing) end += trailing.length;
    const currency = (g.cur ?? (trailing ? '€' : undefined)) as NumberSpan['currency'];

    let scaleRaw = g.scale ?? '';
    // Without a currency sign a letter after a space is a word of its own, not a scale.
    if (!currency && /^\s(?!thousand|million|billion|trillion)/.test(scaleRaw)) {
      end = numStart + numStr.length;
      scaleRaw = '';
    }
    const scaleKey = scaleRaw.trim().toLowerCase();
    const base = parseNumber(numStr, currency === '€' && !scaleKey);
    const otherUnit = !currency && isOtherUnit(scaleRaw.trim(), text.slice(0, start), text.slice(end));
    const scale = scaleKey && !otherUnit ? (SCALE[scaleKey] ?? 1) : 1;

    const suffix = (g.suffix ?? '').trim().replace(/\+$/, '');

    let kind: SpanKind;
    if (currency) kind = 'currency';
    else if (suffix === '%') kind = 'percent';
    else if (suffix) kind = 'multiple';
    else if (!scaleKey && /^(19|20)\d{2}$/.test(numStr)) kind = 'year';
    else kind = 'count';

    const span: NumberSpan = {
      page,
      start,
      end,
      raw: text.slice(start, end),
      kind,
      value: (negative ? -1 : 1) * base * scale,
      approx: g.approx !== undefined,
      plus: g.plus !== undefined || (g.suffix ?? '').endsWith('+'),
    };
    if (currency) span.currency = currency;
    spans.push(span);
    taken.push([start, end]);
  }

  spans.sort((a, b) => a.start - b.start);
  linkRanges(text, spans);
  return spans;
}

/** Without a currency sign, "18m runway" counts months and "500t" counts tonnes, not millions or trillions. */
function isOtherUnit(letter: string, before: string, after: string): boolean {
  if (/[$€£]\s?[\d.,]+\s?(?:[–—-]|to)\s?$/.test(before)) return false; // second end of "$1-2m"
  if (letter === 'm') return /^\s*(?:of\s+)?(?:cash\s+)?runway\b/i.test(after) || /\brunway\b\s*(?:of|is|:|=)?\s*(?:~\s?|about\s+)?(?:[\d.]+\s?(?:[–—-]|to)\s?)?$/i.test(before);
  if (letter === 't') return !/^\s*(?:market|opportunity|tam)\b/i.test(after);
  return letter === 'T' && /^\s*(?:of\s+)?CO(?:2|₂)/i.test(after);
}

/**
 * "grew from $1M to $3M" is a before and an after; "priced from $10 to $20" is a range.
 * `lead` is the text in front of the first figure.
 */
function isChange(lead: string, between: string): boolean {
  if (between.trim() !== 'to' || !/\bfrom\s+$/i.test(lead)) return false;
  const near = lead.slice(-48);
  if (/\b(?:gr[eo]w\w*|rose|ris(?:e|es|en|ing)|increas\w*|jump\w*|climb\w*|scal\w*|went|go(?:es|ing)?|up|down|f[ae]ll\w*|drop\w*|decreas\w*|declin\w*|improv\w*|expand\w*|doubl\w*|tripl\w*|cut|reduc\w*|shr[au]nk\w*|mov\w*)\b/i.test(near)) return true;
  return !/\b(?:pric\w*|costs?|rang\w*|tiers?|plans?|fees?|charg\w*|anywhere|sizes?|contracts?|tickets?)\b/i.test(near);
}

/** "$10–20M", "10-20%", "5 to 8x": link the two ends and share scale, currency and unit. */
function linkRanges(text: string, spans: NumberSpan[]): void {
  for (let i = 0; i + 1 < spans.length; i++) {
    const a = spans[i]!;
    const b = spans[i + 1]!;
    if (a.kind === 'year' || a.kind === 'period' || b.kind === 'period') continue;
    const between = text.slice(a.end, b.start);
    if (!/^\s?(?:[–—-]|to)\s?$/.test(between)) continue;
    // A dash between two plain years is a date range, not a value range.
    if (a.kind === 'count' && b.kind === 'year') continue;
    // A change is two separate figures, but "from $1 to $3M" still shares what is written once.
    if (isChange(text.slice(0, a.start), between)) a.before = true;
    else {
      a.rangeWith = i + 1;
      b.rangeWith = i;
    }
    // The first end inherits what is written only once, after the second end.
    const aRaw = a.raw.replace(/[^\d.,]+$/, '');
    if (a.raw === aRaw || /\d$/.test(a.raw)) {
      const aBase = parseNumber(aRaw.replace(/^[^\d]+/, ''));
      // "12-18m runway": an "m" that was read as months scales nothing.
      const bScale = Math.abs(b.value) === parseNumber(b.raw.replace(/[^\d.,]/g, '').replace(/[.,]+$/, '')) ? 1 : scaleOf(b.raw);
      if (bScale !== 1 && scaleOf(a.raw) === 1) a.value = aBase * bScale * Math.sign(a.value || 1);
      if (a.kind === 'count' && b.kind !== 'count' && b.kind !== 'year') a.kind = b.kind;
      if (!a.currency && b.currency) a.currency = b.currency;
    }
    if (!b.currency && a.currency) {
      b.currency = a.currency;
      if (b.kind === 'count') b.kind = 'currency';
    }
    i++; // a range consumes both spans
  }
}

function scaleOf(raw: string): number {
  const m = /(thousand|million|billion|trillion|MM|mm|bn|Bn|BN|mn|tn|[KkMmBbTt])\+?(?:\s?(?:%|x|X|×)\+?|\s?€)?$/.exec(raw.trim());
  if (!m) return 1;
  return SCALE[m[1]!.toLowerCase()] ?? 1;
}

/** Spans that count towards the coverage line (metrics, not years or period labels). */
export function isMetricSpan(s: NumberSpan): boolean {
  return s.kind !== 'year' && s.kind !== 'period';
}
