import type { PDFDocumentProxy } from 'pdfjs-dist';
import { buildPageText, type RawTextItem } from './layout';
import { IngestError, type Deck } from './types';

/** Decks above this many pages ask the user to pick pages (keeps the free quota safe). */
export const MAX_PAGES = 30;

/** The subset of the pdf.js module we use, so browser and Node (tests) can inject their build. */
export interface PdfJsLike {
  getDocument(src: { data: Uint8Array; isEvalSupported?: boolean; useSystemFonts?: boolean }): { promise: Promise<PDFDocumentProxy> };
}

/** Reads every page's positioned text. Page images are rendered separately (browser only). */
export async function readDeck(pdfjs: PdfJsLike, bytes: Uint8Array, name: string): Promise<{ deck: Deck; doc: PDFDocumentProxy }> {
  const sha256 = await sha256Hex(bytes);
  let doc: PDFDocumentProxy;
  try {
    // pdf.js may transfer (detach) the buffer it is given, so pass a copy.
    doc = await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const name_ = err instanceof Error ? err.name : '';
    if (name_ === 'PasswordException' || /password/i.test(msg)) {
      throw new IngestError('encrypted', 'This PDF is password-protected. Export an unprotected copy and try again.');
    }
    throw new IngestError('broken', `This file could not be read as a PDF (${msg}).`);
  }
  if (doc.numPages === 0) throw new IngestError('empty', 'This PDF has no pages.');
  if (doc.numPages > MAX_PAGES) {
    throw new IngestError('too_large', `This deck has ${doc.numPages} pages; Backsolve reads up to ${MAX_PAGES}. Save the slides that carry numbers as a shorter PDF and drop that.`);
  }

  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    const items = content.items.filter((it): it is RawTextItem & typeof it => 'str' in it);
    const view = page.view as [number, number, number, number];
    pages.push(buildPageText(n, items as RawTextItem[], { view }));
  }
  return { deck: { name, pageCount: doc.numPages, pages, sha256 }, doc };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
