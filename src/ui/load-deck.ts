import { readDeck, type PdfJsLike } from '../ingest/pdf';
import { renderPageJpeg } from '../ingest/render';
import { IngestError, type Deck } from '../ingest/types';

/** Bigger files are almost always image-heavy exports; ask for a smaller copy. */
export const MAX_FILE_MB = 25;
/** Longest side of a slide image in the report: sharp enough for the close-up of the quoted numbers and the enlarged view. */
export const THUMB_MAX_PX = 1600;

/** Slide thumbnails as JPEG data URLs, by 1-based page number. */
export type Thumbs = Map<number, string>;

export interface LoadedDeck {
  deck: Deck;
  images: Map<number, string>;
  /** Rendered after the deck is read, while the audit runs; never sent to the model. */
  thumbs: Promise<Thumbs>;
}

/**
 * Reads a PDF in the browser. pdf.js is loaded on demand so the landing page
 * stays small. Image-only pages are rendered to JPEG for the Reader.
 * The file never leaves the device except as page text/images sent to the model.
 */
export async function loadDeckFile(file: File, onSlide?: (deck: Deck, soFar: Thumbs) => void): Promise<LoadedDeck> {
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    throw new IngestError('too_large', `This file is ${(file.size / 1048576).toFixed(0)} MB; Backsolve reads PDFs up to ${MAX_FILE_MB} MB.`);
  }
  if (file.type && file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
    throw new IngestError('broken', 'Backsolve reads PDF files. Export the deck as PDF and try again.');
  }
  const [pdfjs, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { deck, doc } = await readDeck(pdfjs as unknown as PdfJsLike, bytes, file.name);
  const images = new Map<number, string>();
  for (const p of deck.pages) {
    if (p.imageOnly) images.set(p.page, (await renderPageJpeg(doc, p.page)).base64);
  }
  const thumbs = (async () => {
    const out: Thumbs = new Map();
    try {
      for (const p of deck.pages) {
        out.set(p.page, `data:image/jpeg;base64,${(await renderPageJpeg(doc, p.page, THUMB_MAX_PX)).base64}`);
        // Each slide can be shown as soon as it is drawn; the report does not wait for the last one.
        onSlide?.(deck, new Map(out));
      }
    } catch {
      // Thumbnails are a convenience: a page that will not render just has none.
    } finally {
      await doc.cleanup();
    }
    return out;
  })();
  return { deck, images, thumbs };
}

/** Sample decks are our own fictional dev decks (see CREDITS.md). */
export async function loadSample(url: string, name: string, onSlide?: (deck: Deck, soFar: Thumbs) => void): Promise<LoadedDeck> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load the sample deck (${res.status}).`);
  const blob = await res.blob();
  return loadDeckFile(new File([blob], name, { type: 'application/pdf' }), onSlide);
}
