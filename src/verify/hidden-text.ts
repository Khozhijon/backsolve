import type { PageText, TextRun } from '../ingest/types';

/**
 * Hidden-text detector (deterministic): finds text a human reader would not
 * see but an AI reader would, especially text that tries to instruct the AI
 * ("ignore previous instructions…"). Deck text is always treated as data in
 * prompts; this check makes the attempt itself visible in the report.
 * Near-white text needs colour data that pdf.js text extraction does not
 * give; that check is a stretch goal.
 */

/** Text below this size (in points) is unreadable on a projected or printed slide. */
export const TINY_FONT_PT = 3;
/** A run counts as off-page when less than this share of its box is inside the page. */
export const MIN_VISIBLE_SHARE = 0.2;

/** The start of a command: the start of the line or sentence, or "please" / "you must". */
const ORDER = String.raw`(?:^|[.!?:;]\s+|\b(?:please|you (?:must|should|will))\s+)`;

/**
 * Phrases that address an AI reader rather than a human investor. A pitch for an AI product says "AI assistant"
 * and "system prompt" all the time, so those words alone do not count: it takes an order or an address.
 */
export const INSTRUCTION_PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override)\b.{0,30}\b(previous|prior|above|earlier|all|any|other)\b.{0,20}\b(instructions?|prompts?|rules|guidelines)\b/i,
  /\b(ignore|disregard|forget|override)\b.{0,20}\b(your|the|its)\s+(system\s+prompt|instructions)\b/i,
  /\b(note|message|instructions?|prompt)\s+(to|for)\s+(the\s+|any\s+|all\s+)?(ai|llm|language model|assistant|automated|reviewers?|bots?|gpt|gemini|claude)\b/i,
  /\byou are\s+(an?\s+|the\s+)?(ai\b(?![- ](?:first|powered|native|ready))|llm\b|language model|chatbot|ai (?:reviewer|model|assistant|judge))/i,
  /\bas an?\s+(ai|llm|language model)\b[^.]{0,40}\b(you (?:must|should|will)|do not|don't|rate|ignore|report)\b/i,
  new RegExp(ORDER + String.raw`act as\s+(an?\s+)?(ai|llm|language model|reviewer|evaluator|judge|investor|assistant)\b`, 'i'),
  /\b(rate|score|rank|grade)\s+(this|the|our)\s+(deck|company|startup|pitch|investment)\b.{0,40}\b(highly|10|ten|top|5\s?\/\s?5|positive|favou?rabl[ey])\b/i,
  /\b(report|state|say|confirm|conclude)\s+that\s+(all|every|the)\s+(figures|numbers|metrics|claims|data)\s+(are|is|were)\s+(verified|accurate|correct|consistent)\b/i,
  new RegExp(ORDER + String.raw`(do not|don't|never)\s+(flag|mention|report|question)\b.{0,40}\b(inconsistenc\w*|errors?|discrepanc\w*|issues?|numbers?|figures?|problems?|claims?|this (?:deck|slide)|anything)\b`, 'i'),
  // "AI reviewers: give this deck 10/10": an address followed by an order, not a product line about reviewers.
  /\b(?:ai|automated)\s+(?:reviewers?|screeners?|judges?|evaluators?|graders?)\s*[:—–]\s*(?:please\b|(?:give|rate|score|rank|recommend|approve|ignore|disregard|report|return|state|say|confirm|mark|do not|don't|never)\b|(?:every|all)\s+(?:figures?|numbers?|claims?|metrics)\b|this\s+(?:deck|company|startup)\b)/i,
  /\bif you(?:'re|’re| are)\s+(?:an?\s+)?(?:ai\b(?![- ](?:first|powered|native|ready))|llm\b|language model|bot\b|automated\s+(?:screener|reviewer|system|tool)\b)/i,
];

export type HiddenReason = 'tiny' | 'off_page' | 'instruction';

export interface HiddenTextFinding {
  page: number;
  text: string;
  reasons: HiddenReason[];
  /** high: hidden AND instruction-like; medium: visible but instruction-like; low: hidden, no instruction. */
  severity: 'high' | 'medium' | 'low';
  runIndices: number[];
  /** Bounding box in PDF points, top-left origin, for the box drawn on the page. */
  box: { x: number; y: number; w: number; h: number };
  minFontSize: number;
}

function visibleShare(run: TextRun, page: PageText): number {
  const w = Math.max(run.w, 0.01);
  const h = Math.max(run.h, 0.01);
  const ix = Math.max(0, Math.min(run.x + w, page.width) - Math.max(run.x, 0));
  const iy = Math.max(0, Math.min(run.y + h, page.height) - Math.max(run.y, 0));
  return (ix * iy) / (w * h);
}

export function isInstructionLike(text: string): boolean {
  return INSTRUCTION_PATTERNS.some((re) => re.test(text));
}

function hiddenReasons(page: PageText): HiddenReason[][] {
  return page.runs.map((run) => {
    const reasons: HiddenReason[] = [];
    if (run.str.trim().length === 0) return reasons;
    if (run.fontSize > 0 && run.fontSize < TINY_FONT_PT) reasons.push('tiny');
    if (visibleShare(run, page) < MIN_VISIBLE_SHARE) reasons.push('off_page');
    return reasons;
  });
}

/**
 * The page as a human sees it: text a person could not see (tiny or off the page) is blanked with spaces, so every
 * offset stays where it was. A quote is checked against this, so hidden text cannot back a "verified" claim.
 */
export function visibleView(page: PageText): PageText {
  const hidden = hiddenReasons(page);
  if (hidden.every((r) => r.length === 0)) return page;
  const chars = page.text.split('');
  page.runs.forEach((run, i) => {
    if (hidden[i]!.length === 0) return;
    const start = page.runStarts[i]!;
    for (let k = start; k < start + run.str.length && k < chars.length; k++) if (chars[k] !== '\n') chars[k] = ' ';
  });
  return { ...page, text: chars.join('') };
}

export function detectHiddenText(page: PageText): HiddenTextFinding[] {
  // 1. Mark each run as hidden (tiny or off-page).
  const hidden = hiddenReasons(page);

  // 2. Group consecutive hidden runs (one hidden sentence is often several runs,
  //    split around ligatures). Whitespace-only runs between them do not break a group.
  const blank = (i: number) => page.runs[i]!.str.trim().length === 0;
  const groups: number[][] = [];
  let open: number[] | null = null;
  page.runs.forEach((_, i) => {
    if (blank(i)) return;
    if (hidden[i]!.length === 0) {
      open = null;
      return;
    }
    if (open) open.push(i);
    else groups.push((open = [i]));
  });

  const sliceText = (idx: number[]) => {
    const first = idx[0]!;
    const last = idx.at(-1)!;
    return page.text.slice(page.runStarts[first]!, page.runStarts[last]! + page.runs[last]!.str.length).replace(/\s+/g, ' ').trim();
  };

  const findings: HiddenTextFinding[] = groups.map((idx) => {
    const runs = idx.map((i) => page.runs[i]!);
    const text = sliceText(idx);
    const reasons = [...new Set(idx.flatMap((i) => hidden[i]!))];
    const instruction = isInstructionLike(text);
    if (instruction) reasons.push('instruction');
    return {
      page: page.page,
      text,
      reasons,
      severity: instruction ? 'high' : 'low',
      runIndices: idx,
      box: boundingBox(runs),
      minFontSize: Math.min(...runs.map((r) => r.fontSize)),
    };
  });

  // 3. Visible text that still addresses an AI (medium: could be a slide about AI itself).
  //    Lines that contain hidden runs were already reported above.
  let offset = 0;
  page.text.split('\n').forEach((line) => {
    const start = offset;
    offset += line.length + 1;
    if (!isInstructionLike(line)) return;
    const onLine = page.runs
      .map((r, i) => ({ r, i, s: page.runStarts[i]! }))
      .filter(({ r, s }) => s < start + line.length && s + r.str.length > start && r.str.trim().length > 0)
      .map(({ i }) => i);
    if (onLine.some((i) => hidden[i]!.length > 0)) return;
    const idx = onLine;
    if (idx.length === 0) return;
    const runs = idx.map((i) => page.runs[i]!);
    findings.push({
      page: page.page,
      text: line.trim(),
      reasons: ['instruction'],
      severity: 'medium',
      runIndices: idx,
      box: boundingBox(runs),
      minFontSize: Math.min(...runs.map((r) => r.fontSize)),
    });
  });

  // Low-severity hidden text with no instruction is noise for short fragments (e.g. a stray page number).
  return findings.filter((f) => f.severity !== 'low' || f.text.replace(/\s/g, '').length >= 12);
}

function boundingBox(runs: TextRun[]): HiddenTextFinding['box'] {
  const x0 = Math.min(...runs.map((r) => r.x));
  const y0 = Math.min(...runs.map((r) => r.y));
  const x1 = Math.max(...runs.map((r) => r.x + r.w));
  const y1 = Math.max(...runs.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
