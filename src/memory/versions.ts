import type { Report } from '../pipeline/pipeline';
import type { Finding } from '../schema/finding';
import { valuesClose } from '../verify/quote';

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
  fixed: Finding[];
  still: Finding[];
  added: Finding[];
  /** Problems in the earlier audit that are absent now, but the new run did not finish, so they cannot be called fixed. */
  unchecked: Finding[];
}

/** True when the newer run could not look at the whole deck (a failed agent, unread slides, quotes that were not on the slides). */
export function runIncomplete(r: Pick<Report, 'notChecked'>): boolean {
  return (r.notChecked ?? []).some((n) => /could not be read|did not finish|cannot vouch|no figures|switched off|Reader failed/i.test(n));
}

export function compareVersions(before: Report, after: Report): VersionDiff {
  const left = new Map<string, number>();
  for (const f of after.findings) left.set(fingerprint(f), (left.get(fingerprint(f)) ?? 0) + 1);
  const fixed: Finding[] = [];
  const matched = new Map<string, number>();
  for (const f of before.findings) {
    const key = fingerprint(f);
    const n = left.get(key) ?? 0;
    if (n > 0) {
      left.set(key, n - 1);
      matched.set(key, (matched.get(key) ?? 0) + 1);
    } else fixed.push(f);
  }
  // A run that did not finish proves nothing about what is missing: do not call those problems fixed.
  const unchecked = runIncomplete(after) ? fixed.splice(0, fixed.length) : [];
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
  return { fixed, still, added, unchecked };
}
