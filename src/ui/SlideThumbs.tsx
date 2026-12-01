import type { Deck } from '../ingest/types';
import type { VerifiedClaim } from '../schema/claim';
import type { Finding } from '../schema/finding';
import { findingHighlights } from './highlights';
import type { Thumbs } from './load-deck';

/** More slides than this per finding would push the explanation off screen. */
const MAX_THUMBS = 3;

export interface Slides {
  deck: Deck;
  thumbs: Thumbs;
}

/** The slides a finding is about, with its quoted numbers and hidden text outlined. */
export function FindingSlides({ finding, claims, slides }: { finding: Finding; claims: VerifiedClaim[]; slides: Slides }) {
  const boxes = findingHighlights(finding, claims, slides.deck);
  const pages = [...new Set([...finding.pages, ...boxes.keys()])].sort((a, b) => a - b).filter((n) => slides.thumbs.has(n));
  if (pages.length === 0) return null;
  return (
    <div class="thumbs">
      {pages.slice(0, MAX_THUMBS).map((n) => {
        const page = slides.deck.pages[n - 1]!;
        const marks = boxes.get(n) ?? [];
        const offPage = marks.some((b) => b.offPage);
        return (
          <figure key={n} class="thumb">
            <div class="thumb-frame">
              <img src={slides.thumbs.get(n)} alt={`Slide ${n}`} loading="lazy" />
              <svg viewBox={`0 0 ${page.width} ${page.height}`} preserveAspectRatio="none" aria-hidden="true">
                {marks.map((b, i) => (
                  <rect key={i} class={`hl ${b.kind}${b.offPage ? ' off' : ''}`} x={b.x} y={b.y} width={b.w} height={b.h} rx={2} />
                ))}
              </svg>
            </div>
            <figcaption class="muted small">
              Slide {n}
              {marks.length > 0 ? ` · ${marks.length} marked` : ''}
              {offPage ? ' · text placed off the slide, shown at the edge' : ''}
            </figcaption>
          </figure>
        );
      })}
      {pages.length > MAX_THUMBS && <span class="muted small">+{pages.length - MAX_THUMBS} more slides</span>}
    </div>
  );
}
