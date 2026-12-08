import type { ComponentChildren } from 'preact';
import { useRef, useState } from 'preact/hooks';
import type { Deck } from '../ingest/types';
import type { VerifiedClaim } from '../schema/claim';
import type { Finding } from '../schema/finding';
import { detectHiddenText } from '../verify/hidden-text';
import { findingHighlights, type HighlightBox } from './highlights';
import type { Thumbs } from './load-deck';

export interface Slides {
  deck: Deck;
  thumbs: Thumbs;
}

/** A slide image with the boxes drawn over it in page points, at any display size. */
function SlideFrame({ src, width, height, marks, alt }: { src: string; width: number; height: number; marks: HighlightBox[]; alt: string }) {
  return (
    <div class="thumb-frame">
      <img src={src} alt={alt} />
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

/**
 * The part of a slide to show magnified: around its quoted numbers, with some context.
 * Undefined when the numbers are spread over so much of the slide that a close-up would not enlarge them.
 */
export function closeUp(marks: HighlightBox[], page: { width: number; height: number }): { x: number; y: number; w: number; h: number } | undefined {
  const quotes = marks.filter((m) => m.kind === 'quote');
  if (quotes.length === 0) return undefined;
  const left = Math.min(...quotes.map((m) => m.x));
  const top = Math.min(...quotes.map((m) => m.y));
  const spanW = Math.max(...quotes.map((m) => m.x + m.w)) - left;
  const spanH = Math.max(...quotes.map((m) => m.y + m.h)) - top;
  if (spanW > page.width * 0.5 || spanH > page.height * 0.45) return undefined;
  const w = Math.max(spanW + 16, page.width * 0.22);
  const h = Math.max(spanH + 16, w * 0.34);
  const x = Math.min(Math.max(left + spanW / 2 - w / 2, 0), page.width - w);
  const y = Math.min(Math.max(top + spanH / 2 - h / 2, 0), page.height - h);
  return { x, y, w, h };
}

/**
 * The slide a finding is about, large, with its quoted numbers and hidden text outlined, and a close-up of
 * the numbers beside it. Other slides are one click away. `children` is shown in the column next to the slide.
 */
export function FindingSlides({ finding, claims, slides, children }: { finding: Finding; claims: VerifiedClaim[]; slides: Slides; children?: ComponentChildren }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [picked, setPicked] = useState<number | undefined>(undefined);
  const boxes = findingHighlights(finding, claims, slides.deck);
  const pages = [...new Set([...finding.pages, ...boxes.keys()])].sort((a, b) => a - b).filter((n) => slides.thumbs.has(n));
  // Open on a slide that has something marked, not merely the first one cited.
  const current = picked !== undefined && pages.includes(picked) ? picked : (pages.find((n) => boxes.has(n)) ?? pages[0]);
  if (current === undefined) {
    return (
      <div class="proofrow">
        {finding.pages.length > 0 && <div class="slide-wait">Drawing the slide…</div>}
        {children}
      </div>
    );
  }

  const page = slides.deck.pages[current - 1]!;
  const marks = boxes.get(current) ?? [];
  const zoom = closeUp(marks, page);
  // Text hidden from people stays unreadable however far the slide is enlarged: print it.
  const hidden = finding.category === 'hidden_text' ? detectHiddenText(page).filter((h) => finding.explanation.includes(h.text.slice(0, 200))) : [];
  const index = pages.indexOf(current);
  const step = (by: number) => {
    const next = pages[index + by];
    if (next !== undefined) setPicked(next);
  };

  return (
    <div class={`proofrow${zoom || children || hidden.length > 0 ? ' two' : ''}`}>
    <figure class="evidence">
      {pages.length > 1 && (
        <div class="slide-tabs" role="group" aria-label="Slides for this problem">
          {pages.map((n) => (
            <button key={n} type="button" aria-pressed={n === current} onClick={() => setPicked(n)}>
              Slide {n}
            </button>
          ))}
        </div>
      )}
      <button type="button" class="thumb-open" onClick={() => dialog.current?.showModal()} aria-label={`Enlarge slide ${current}`}>
        <SlideFrame src={slides.thumbs.get(current)!} width={page.width} height={page.height} marks={marks} alt={`Slide ${current}`} />
      </button>
      <figcaption class="muted small">{caption(current, marks)}</figcaption>
      <dialog
        ref={dialog}
        class="slide-dialog"
        aria-label={`Slide ${current}, enlarged`}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') step(-1);
          else if (e.key === 'ArrowRight') step(1);
          else return;
          e.preventDefault();
        }}
        // A click on the backdrop (the dialog element itself, outside its content) closes it.
        onClick={(e) => e.target === dialog.current && dialog.current?.close()}
      >
        <figure class="slide-big">
          <SlideFrame src={slides.thumbs.get(current)!} width={page.width} height={page.height} marks={marks} alt={`Slide ${current}, enlarged`} />
          <figcaption class="muted small">
            <span>{caption(current, marks)}</span>
            <span class="slide-nav">
              <button type="button" class="link" disabled={index <= 0} onClick={() => step(-1)} aria-label="Previous slide">
                ← Previous
              </button>
              <button type="button" class="link" disabled={index >= pages.length - 1} onClick={() => step(1)} aria-label="Next slide">
                Next →
              </button>
              <button type="button" class="link" onClick={() => dialog.current?.close()}>
                Close
              </button>
            </span>
          </figcaption>
        </figure>
      </dialog>
    </figure>
    {(zoom || children || hidden.length > 0) && (
      <div class="side">
        {hidden.map((h, i) => (
          <figure key={i} class="unhidden">
            <figcaption>
              Hidden on slide {current}
              {h.reasons.includes('tiny') ? ` in ${h.minFontSize.toFixed(1)} pt type` : h.reasons.includes('off_page') ? ' outside the page' : ''}, shown here at a readable size
            </figcaption>
            <blockquote>{h.text}</blockquote>
          </figure>
        ))}
        {zoom && (
          <figure class="loupe-fig">
            <div class="loupe" style={{ aspectRatio: `${zoom.w} / ${zoom.h}` }}>
              <img src={slides.thumbs.get(current)!} alt={`Close-up of the numbers on slide ${current}`} style={{ width: `${(page.width / zoom.w) * 100}%`, left: `${(-zoom.x / zoom.w) * 100}%`, top: `${(-zoom.y / zoom.h) * 100}%` }} />
              <svg viewBox={`${zoom.x} ${zoom.y} ${zoom.w} ${zoom.h}`} preserveAspectRatio="none" aria-hidden="true">
                {marks.map((b, i) => (
                  <rect key={i} class={`hl ${b.kind}`} x={b.x} y={b.y} width={b.w} height={b.h} rx={2} />
                ))}
              </svg>
            </div>
            <figcaption class="muted small">Close-up of slide {current}</figcaption>
          </figure>
        )}
        {children}
      </div>
    )}
    </div>
  );
}
