import { useRef, useState } from 'preact/hooks';
import type { Deck } from '../ingest/types';
import type { VerifiedClaim } from '../schema/claim';
import type { Finding } from '../schema/finding';
import { findingHighlights, type HighlightBox } from './highlights';
import type { Thumbs } from './load-deck';

/** More slides than this per finding would push the explanation off screen. */
const MAX_THUMBS = 3;

export interface Slides {
  deck: Deck;
  thumbs: Thumbs;
}

/** A slide image with the boxes drawn over it in page points, at any display size. */
function SlideFrame({ src, width, height, marks, alt }: { src: string; width: number; height: number; marks: HighlightBox[]; alt: string }) {
  return (
    <div class="thumb-frame">
      <img src={src} alt={alt} loading="lazy" />
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
        {marks.map((b, i) => (
          <rect key={i} class={`hl ${b.kind}${b.offPage ? ' off' : ''}`} x={b.x} y={b.y} width={b.w} height={b.h} rx={2} />
        ))}
      </svg>
    </div>
  );
}

const caption = (n: number, marks: HighlightBox[]) =>
  `Slide ${n}${marks.length > 0 ? ` · ${marks.length} marked` : ''}${marks.some((b) => b.offPage) ? ' · text placed off the slide, shown at the edge' : ''}`;

/** The slides a finding is about, with its quoted numbers and hidden text outlined. Click one to enlarge it. */
export function FindingSlides({ finding, claims, slides }: { finding: Finding; claims: VerifiedClaim[]; slides: Slides }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState<number | undefined>(undefined);
  const boxes = findingHighlights(finding, claims, slides.deck);
  const pages = [...new Set([...finding.pages, ...boxes.keys()])].sort((a, b) => a - b).filter((n) => slides.thumbs.has(n));
  if (pages.length === 0) return null;

  const show = (n: number) => {
    setOpen(n);
    dialog.current?.showModal();
  };
  const big = open !== undefined ? slides.deck.pages[open - 1] : undefined;

  return (
    <div class="thumbs">
      {pages.slice(0, MAX_THUMBS).map((n) => {
        const page = slides.deck.pages[n - 1]!;
        const marks = boxes.get(n) ?? [];
        return (
          <figure key={n} class="thumb">
            <button type="button" class="thumb-open" onClick={() => show(n)} aria-label={`Enlarge slide ${n}`}>
              <SlideFrame src={slides.thumbs.get(n)!} width={page.width} height={page.height} marks={marks} alt={`Slide ${n}`} />
            </button>
            <figcaption class="muted small">{caption(n, marks)}</figcaption>
          </figure>
        );
      })}
      {pages.length > MAX_THUMBS && <span class="muted small">+{pages.length - MAX_THUMBS} more slides</span>}
      <dialog
        ref={dialog}
        class="slide-dialog"
        aria-label={open !== undefined ? `Slide ${open}, enlarged` : 'Slide'}
        onClose={() => setOpen(undefined)}
        // A click on the backdrop (the dialog element itself, outside its content) closes it.
        onClick={(e) => e.target === dialog.current && dialog.current?.close()}
      >
        {big && open !== undefined && (
          <figure class="slide-big">
            <SlideFrame src={slides.thumbs.get(open)!} width={big.width} height={big.height} marks={boxes.get(open) ?? []} alt={`Slide ${open}, enlarged`} />
            <figcaption class="muted small">
              {caption(open, boxes.get(open) ?? [])}{' '}
              <button type="button" class="link" onClick={() => dialog.current?.close()}>
                Close
              </button>
            </figcaption>
          </figure>
        )}
      </dialog>
    </div>
  );
}
