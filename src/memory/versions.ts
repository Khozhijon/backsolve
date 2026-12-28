import type { Report } from '../pipeline/pipeline';
import type { Finding } from '../schema/finding';
import type { PageText } from '../ingest/types';
import type { VerifiedClaim } from '../schema/claim';
import { valueInText, valuesClose } from '../verify/quote';
import { spotNumbers } from '../verify/spotter';

/**
 * Memory across versions of one deck (code only, no model call): which earlier audit was this deck, and
 * what became of its problems.
 */

/** Share of the smaller deck's figures that must reappear for two audits to be versions of one deck. */
export const SAME_DECK_OVERLAP = 0.5;
export const SAME_DECK_MIN_FIGURES = 5;

/**
 * Stable name of a problem: what is wrong, not which run or which id. Slide numbers move between versions.
 * The subject tells two problems of one kind apart; the Auditor words its titles afresh each run, so there the
 * subject replaces the title.
 */
export function fingerprint(f: Pick<Finding, 'category' | 'title' | 'subject'> & { origin?: Finding['origin'] }): string {
  const title = f.title.toLowerCase().replace(/\bslides? [\d and,]+/g, 'slides').trim();
  if (!f.subject) return `${f.category}|${title}`;
  return f.origin === 'auditor' ? `${f.category}|${f.subject}` : `${f.category}|${title}|${f.subject}`;
}

/** One key per finding of a report, for notes and set-asides: two that would share a fingerprint are numbered. */
export function problemKeys(findings: readonly Finding[]): Map<string, string> {
  const seen = new Map<string, number>();
  const keys = new Map<string, string>();
  for (const f of [...findings].sort((a, b) => (a.pages[0] ?? 0) - (b.pages[0] ?? 0))) {
    const base = fingerprint(f);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    keys.set(f.id, n === 1 ? base : `${base}#${n}`);
  }
  return keys;
}

function figures(report: Report): number[] {
  return [...new Set(report.claims.map((c) => c.value).filter((v): v is number => v !== null && v !== 0))];
}

export function deckOverlap(a: Report, b: Report): number {
  const x = figures(a);
  const y = figures(b);
  if (Math.min(x.length, y.length) < SAME_DECK_MIN_FIGURES) return 0;
  const [small, big] = x.length <= y.length ? [x, y] : [y, x];
  return small.filter((v) => big.some((w) => valuesClose(v, w))).length / small.length;
}

export interface Earlier {
  report: Report;
  savedAt: number;
  /** True for a bundled sample, whose notes are kept apart from a visitor's own decks. */
  sample?: boolean;
}

/** The newest earlier audit of a different file that is plainly the same deck. */
export function previousVersion(report: Report, saved: Earlier[]): Earlier | undefined {
  return [...saved]
    .filter((s) => s.report.deck.sha256 !== report.deck.sha256)
    .sort((a, b) => b.savedAt - a.savedAt)
    .find((s) => deckOverlap(report, s.report) >= SAME_DECK_OVERLAP);
}

export interface VersionDiff {
  /** Absent now, and words or figures it rested on are no longer on the new slides. */
  fixed: Finding[];
  still: Finding[];
  added: Finding[];
  /** Absent now, but everything it rested on is still on the slides (the model may just have missed it), so not called fixed. */
  notFound: Finding[];
  /** Absent now, but the new run did not finish or its slide text is not at hand, so nothing can be said. */
  unchecked: Finding[];
}

/** True when the newer run could not look at the whole deck (a failed agent, unread slides, quotes that were not on the slides). */
export function runIncomplete(r: Pick<Report, 'notChecked'>): boolean {
  return (r.notChecked ?? []).some((n) => /could not be read|did not finish|cannot vouch|no figures|switched off|Reader failed/i.test(n));
}

const plain = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

const UNIT_OF = { money: 'usd', ratio: 'percent', months: 'months', multiple: 'multiple', count: 'count' } as const;

/**
 * True when words or a figure the finding rested on are gone from the new slides. A figure counts as still there
 * if it is written anywhere in the new deck, so a doubtful case is never called fixed.
 */
function evidenceGone(f: Finding, before: Report, after: Report, pages: readonly PageText[]): boolean {
  const texts = pages.map((p) => plain(p.text));
  const said = (words: string) => texts.some((t) => t.includes(plain(words)));
  const written = (value: number, unit: VerifiedClaim['unit']) => pages.some((p) => valueInText(value, unit, p.text));
  const timesWritten = (value: number, unit: VerifiedClaim['unit']) => pages.flatMap((p) => spotNumbers(p.page, p.text)).filter((s) => valueInText(value, unit, s.raw)).length;

  if (f.category === 'hidden_text') {
    // The finding ends with the hidden words themselves, in quotes.
    const words = /: "([\s\S]+)"$/.exec(f.explanation)?.[1];
    return words !== undefined && !said(words);
  }

  const claims = (before.claims ?? []).filter((c) => f.claimIds.includes(c.id));
  if (claims.length > 0) {
    return claims.some((c) => {
      // A figure read from a picture has no text to look for, so its absence proves nothing.
      if (c.from === 'image' || said(c.quote)) return false;
      // Two lines that stated the same figure (15% and 15%) need it written twice to both be standing.
      const lines = new Set(claims.filter((o) => o.unit === c.unit && o.value === c.value).map((o) => plain(o.quote))).size;
      if (c.value !== null && lines > 1 && timesWritten(c.value, c.unit) < lines) return true;
      if (c.value === null) return true;
      const scale = c.verification?.scale;
      const asWritten = scale ? [c.value, c.value / scale] : [c.value];
      const readAgain = (after.claims ?? []).some((a) => a.value !== null && a.unit === c.unit && valuesClose(a.value, c.value!));
      return !readAgain && !asWritten.some((v) => written(v, c.unit));
    });
  }
  // A sum read straight off a slide cites no claim: look for the figure the deck stated.
  return f.implied.some((i) => i.deckValue !== undefined && !written(i.deckValue, UNIT_OF[i.unit]));
}

/** `pages` is the slide text of the newer deck; without it nothing can be called fixed. */
export function compareVersions(before: Report, after: Report, pages?: readonly PageText[]): VersionDiff {
  const left = new Map<string, number>();
  for (const f of after.findings) left.set(fingerprint(f), (left.get(fingerprint(f)) ?? 0) + 1);
  const absent: Finding[] = [];
  const matched = new Map<string, number>();
  for (const f of before.findings) {
    const key = fingerprint(f);
    const n = left.get(key) ?? 0;
    if (n > 0) {
      left.set(key, n - 1);
      matched.set(key, (matched.get(key) ?? 0) + 1);
    } else absent.push(f);
  }
  const fixed: Finding[] = [];
  const notFound: Finding[] = [];
  const unchecked: Finding[] = [];
  // A run that did not finish proves nothing about what is missing, and neither does a report with no slide text.
  for (const f of absent) {
    if (runIncomplete(after) || !pages?.length) unchecked.push(f);
    else (evidenceGone(f, before, after, pages) ? fixed : notFound).push(f);
  }
  const still: Finding[] = [];
  const added: Finding[] = [];
  for (const f of after.findings) {
    const key = fingerprint(f);
    const n = matched.get(key) ?? 0;
    if (n > 0) {
      matched.set(key, n - 1);
      still.push(f);
    } else added.push(f);
  }
  return { fixed, still, added, notFound, unchecked };
}
