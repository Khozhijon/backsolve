import { runsForRange } from '../ingest/layout';
import type { Deck, PageText, TextRun } from '../ingest/types';
import type { VerifiedClaim } from '../schema/claim';
import type { Finding } from '../schema/finding';
import { detectHiddenText } from '../verify/hidden-text';

/** A box drawn over a slide thumbnail, in PDF points, top-left origin. */
export interface HighlightBox {
  x: number;
  y: number;
  w: number;
  h: number;
  /** quote: a number the finding used; hidden: text aimed at AI or hidden from people. */
  kind: 'quote' | 'hidden';
  /** The text sits partly or fully off the slide; the box is pulled to the nearest edge. */
  offPage: boolean;
}

/** Padding around a box, so the outline does not cover the glyphs. */
const PAD_PT = 2;
/** Tiny text (< 3 pt) would draw an invisible box; grow it to at least this size. */
const MIN_BOX_PT = 10;

/**
 * Where on each slide a finding's evidence sits: the quoted spans of the
 * claims it cites (from the character range the quote check found) and,
 * for hidden-text findings, the box the hidden-text check measured.
 * Claims read from a page image have no text position and get no box.
 */
export function findingHighlights(finding: Finding, claims: VerifiedClaim[], deck: Deck): Map<number, HighlightBox[]> {
  const out = new Map<number, HighlightBox[]>();
  const add = (page: PageText, box: HighlightBox) => {
    const list = out.get(page.page) ?? [];
    list.push(box);
    out.set(page.page, list);
  };

  const byId = new Map(claims.map((c) => [c.id, c]));
  for (const id of finding.claimIds) {
    const v = byId.get(id)?.verification;
    if (!v || v.status === 'rejected' || v.start === undefined || v.end === undefined) continue;
    const page = deck.pages[v.page - 1];
    if (!page) continue;
    for (const line of lines(runsForRange(page, v.start, v.end).map((i) => page.runs[i]!))) {
      add(page, fit(bounds(line), page, 'quote'));
    }
  }

  if (finding.category === 'hidden_text') {
    for (const n of finding.pages) {
      const page = deck.pages[n - 1];
      if (!page) continue;
      const found = detectHiddenText(page).filter((h) => h.severity === finding.severity);
      // The finding quotes the first 200 characters of the hidden text; use that to pick the right one.
      const own = found.filter((h) => finding.explanation.includes(h.text.slice(0, 200)));
      for (const h of own.length ? own : found) add(page, fit(h.box, page, 'hidden'));
    }
  }
  return out;
}

/** Splits runs into visual lines (baselines within half a font size), so a two-line quote gets two boxes, not one tall one. */
function lines(runs: TextRun[]): TextRun[][] {
  const out: TextRun[][] = [];
  for (const r of runs) {
    if (r.str.trim().length === 0) continue;
    const base = r.y + r.h;
    const line = out.find((l) => Math.abs(l[0]!.y + l[0]!.h - base) <= Math.max(r.fontSize, l[0]!.fontSize) * 0.5);
    if (line) line.push(r);
    else out.push([r]);
  }
  return out;
}

function bounds(runs: TextRun[]): { x: number; y: number; w: number; h: number } {
  const x0 = Math.min(...runs.map((r) => r.x));
  const y0 = Math.min(...runs.map((r) => r.y));
  const x1 = Math.max(...runs.map((r) => r.x + r.w));
  const y1 = Math.max(...runs.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Pads the box, grows tiny ones to a visible size, and pulls off-page boxes onto the slide edge. */
export function fit(b: { x: number; y: number; w: number; h: number }, page: Pick<PageText, 'width' | 'height'>, kind: HighlightBox['kind']): HighlightBox {
  let { x, y, w, h } = b;
  const offPage = x + w <= 0 || y + h <= 0 || x >= page.width || y >= page.height || x < 0 || y < 0 || x + w > page.width || y + h > page.height;
  x -= PAD_PT;
  y -= PAD_PT;
  w += 2 * PAD_PT;
  h += 2 * PAD_PT;
  if (w < MIN_BOX_PT) {
    x -= (MIN_BOX_PT - w) / 2;
    w = MIN_BOX_PT;
  }
  if (h < MIN_BOX_PT) {
    y -= (MIN_BOX_PT - h) / 2;
    h = MIN_BOX_PT;
  }
  w = Math.min(w, page.width);
  h = Math.min(h, page.height);
  x = Math.min(Math.max(x, 0), page.width - w);
  y = Math.min(Math.max(y, 0), page.height - h);
  return { x, y, w, h, kind, offPage };
}
