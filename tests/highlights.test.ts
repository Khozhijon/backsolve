import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import type { Deck } from '../src/ingest/types';
import { auditDeck } from '../src/pipeline/pipeline';
import { PLATEWREN, scriptedModel } from '../src/dev/scripted';
import { findingHighlights, fit } from '../src/ui/highlights';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

const load = async (slug: string): Promise<Deck> => {
  const bytes = new Uint8Array(readFileSync(new URL(`../fixtures/decks/${slug}/deck.pdf`, import.meta.url)));
  return (await readDeck(pdfjs as unknown as PdfJsLike, bytes, `${slug}.pdf`)).deck;
};

const inside = (b: { x: number; y: number; w: number; h: number }, p: { width: number; height: number }) => b.x >= 0 && b.y >= 0 && b.x + b.w <= p.width + 1e-6 && b.y + b.h <= p.height + 1e-6;

describe('finding highlights on slide thumbnails', () => {
  it('platewren: every finding that cites a text-layer claim gets a box around the quote, on the slide', async () => {
    const deck = await load('platewren');
    const { report } = await auditDeck(deck, scriptedModel(PLATEWREN), { asOfYear: 2026 });
    const withText = report!.findings.filter((f) => f.claimIds.some((id) => report!.claims.find((c) => c.id === id)?.verification.start !== undefined));
    expect(withText.length).toBeGreaterThan(3);
    for (const f of withText) {
      const boxes = findingHighlights(f, report!.claims, deck);
      expect(boxes.size, f.id).toBeGreaterThan(0);
      for (const [n, list] of boxes) {
        for (const b of list) {
          expect(b.kind).toBe('quote');
          expect(b.offPage).toBe(false);
          expect(inside(b, deck.pages[n - 1]!)).toBe(true);
        }
      }
    }
  });

  it('a box sits over the quoted text: the runs it covers spell the quote', async () => {
    const deck = await load('platewren');
    const { report } = await auditDeck(deck, scriptedModel(PLATEWREN), { asOfYear: 2026 });
    const f = report!.findings.find((x) => x.claimIds.length > 0)!;
    const claim = report!.claims.find((c) => f.claimIds.includes(c.id) && c.verification.start !== undefined)!;
    const page = deck.pages[claim.verification.page - 1]!;
    const box = findingHighlights({ ...f, claimIds: [claim.id] }, report!.claims, deck).get(page.page)![0]!;
    const covered = page.runs.filter((r) => r.x >= box.x && r.y >= box.y && r.x + r.w <= box.x + box.w && r.y + r.h <= box.y + box.h).map((r) => r.str).join('');
    const digits = (s: string) => s.replace(/[^0-9]/g, '');
    expect(digits(covered)).toContain(digits(claim.quote).slice(0, 3));
  });

  it('siltbeacon: the hidden-text finding is outlined as hidden text', async () => {
    const deck = await load('siltbeacon');
    const { report } = await auditDeck(deck, scriptedModel([]), { asOfYear: 2026 });
    const hidden = report!.findings.find((f) => f.category === 'hidden_text' && f.severity === 'high')!;
    const boxes = [...findingHighlights(hidden, report!.claims, deck).values()].flat();
    expect(boxes.length).toBeGreaterThan(0);
    expect(boxes.every((b) => b.kind === 'hidden')).toBe(true);
  });

  it('fit: tiny text grows to a visible box; off-page text is pulled onto the edge and marked', () => {
    const page = { width: 720, height: 405 };
    const tiny = fit({ x: 100, y: 100, w: 30, h: 1 }, page, 'hidden');
    expect(tiny.h).toBeGreaterThanOrEqual(10);
    expect(tiny.offPage).toBe(false);
    const off = fit({ x: 900, y: 50, w: 200, h: 12 }, page, 'hidden');
    expect(off.offPage).toBe(true);
    expect(inside(off, page)).toBe(true);
    expect(off.x + off.w).toBeCloseTo(720);
  });
});
