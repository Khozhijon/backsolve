import type { PDFDocumentProxy } from 'pdfjs-dist';

/** Longest side of a page image sent to the model or shown as a thumbnail. */
export const PAGE_IMAGE_MAX_PX = 1024;
const JPEG_QUALITY = 0.8;

/**
 * Renders one page to a JPEG (browser only: needs a canvas). Used for
 * image-only pages and chart-heavy pages that the Reader reads visually,
 * and for the thumbnails in the run view.
 */
export async function renderPageJpeg(doc: PDFDocumentProxy, pageNumber: number, maxPx = PAGE_IMAGE_MAX_PX): Promise<{ base64: string; width: number; height: number }> {
  const page = await doc.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });
  const scale = maxPx / Math.max(base.width, base.height);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is not available in this browser.');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
  return { base64: dataUrl.slice(dataUrl.indexOf(',') + 1), width: canvas.width, height: canvas.height };
}
