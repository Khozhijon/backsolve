import type { PageText, TextRun } from './types';

/** A page with fewer non-space characters than this is treated as image-only (scan or chart). */
export const IMAGE_ONLY_MIN_CHARS = 20;

/** Minimal shape of a pdf.js TextItem that we rely on. */
export interface RawTextItem {
  str: string;
  /** [a, b, c, d, e, f] text matrix in PDF user space (y up). */
  transform: number[];
  width: number;
  height: number;
  fontName?: string;
  hasEOL?: boolean;
}

export interface PageBox {
  /** Page box in PDF user space: [x0, y0, x1, y1]. */
  view: [number, number, number, number];
}

/**
 * Turns pdf.js text items into positioned runs (top-left origin) and one
 * page string with offsets, so a character range found in `text` maps back
 * to the runs that drew it (for highlighting and the hidden-text check).
 * Rotated pages are rare in decks; they keep unrotated coordinates.
 */
export function buildPageText(page: number, items: RawTextItem[], box: PageBox): PageText {
  const [x0, y0, x1, y1] = box.view;
  const width = x1 - x0;
  const height = y1 - y0;

  const runs: TextRun[] = [];
  const eolAfter = new Set<number>();
  for (const item of items) {
    if (item.str.length === 0) {
      // pdf.js marks line ends with empty items; keep the break on the previous run.
      if (item.hasEOL && runs.length > 0) eolAfter.add(runs.length - 1);
      continue;
    }
    const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = item.transform;
    const fontSize = Math.hypot(c, d) || Math.hypot(a, b);
    const h = item.height > 0 ? item.height : fontSize;
    runs.push({
      index: runs.length,
      str: item.str,
      x: e - x0,
      // f is the baseline in y-up space; the run's top edge is one font height above it.
      y: y1 - f - h,
      w: item.width,
      h,
      fontSize,
      fontName: item.fontName ?? '',
    });
    if (item.hasEOL) eolAfter.add(runs.length - 1);
  }

  const { text, runStarts } = joinRuns(runs, eolAfter);
  const nonSpace = text.replace(/\s+/g, '').length;
  return { page, width, height, runs, text, runStarts, imageOnly: nonSpace < IMAGE_ONLY_MIN_CHARS };
}

function joinRuns(runs: TextRun[], eol: Set<number>): { text: string; runStarts: number[] } {
  let text = '';
  const runStarts: number[] = [];
  runs.forEach((run, i) => {
    if (i > 0) {
      const prev = runs[i - 1]!;
      // Compare baselines (top + height), not tops: a ligature glyph run ("fi")
      // can report a different height than the text around it.
      const baselineShift = Math.abs(run.y + run.h - (prev.y + prev.h));
      const newLine = eol.has(i - 1) || baselineShift > Math.max(run.fontSize, prev.fontSize) * 0.5;
      if (newLine) text += '\n';
      else if (!/\s$/.test(text) && !/^\s/.test(run.str) && run.x - (prev.x + prev.w) > prev.fontSize * 0.15) text += ' ';
    }
    runStarts.push(text.length);
    text += run.str;
  });
  return { text, runStarts };
}

/** Indices of the runs that overlap the character range [start, end) of `page.text`. */
export function runsForRange(page: PageText, start: number, end: number): number[] {
  const out: number[] = [];
  page.runs.forEach((run, i) => {
    const rs = page.runStarts[i]!;
    const re = rs + run.str.length;
    if (rs < end && re > start) out.push(i);
  });
  return out;
}
