/** One positioned piece of text on a page, in PDF points, top-left origin (y grows down). */
export interface TextRun {
  index: number;
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Effective font size in points (from the text matrix). The hidden-text check uses it. */
  fontSize: number;
  fontName: string;
}

export interface PageText {
  /** 1-based page number. */
  page: number;
  width: number;
  height: number;
  runs: TextRun[];
  /** All runs joined in reading order, with a space or newline between runs. */
  text: string;
  /** `runStarts[i]` is the offset of run i inside `text`. */
  runStarts: number[];
  /** Fewer than IMAGE_ONLY_MIN_CHARS non-space characters: read from the page image instead. */
  imageOnly: boolean;
}

export interface Deck {
  name: string;
  pageCount: number;
  pages: PageText[];
  /** SHA-256 hex of the file bytes; part of the cache key. */
  sha256: string;
}

export class IngestError extends Error {
  readonly kind: 'encrypted' | 'broken' | 'empty' | 'too_large';
  constructor(kind: IngestError['kind'], message: string) {
    super(message);
    this.name = 'IngestError';
    this.kind = kind;
  }
}
