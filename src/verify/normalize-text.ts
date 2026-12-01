/**
 * Text normalisation for quote matching, with an offset map back to the
 * original string so a match can be highlighted on the slide.
 * Folds: Unicode compatibility forms, case, curly quotes, dashes and minus
 * signs, the × sign, non-breaking spaces, and whitespace runs.
 */

const FOLD: Record<string, string> = {
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
  '–': '-',
  '—': '-',
  '−': '-',
  '×': 'x',
  ' ': ' ',
};

export interface Normalized {
  text: string;
  /** `map[i]` is the index in the original string of normalised char i. */
  map: number[];
}

export function normalizeWithMap(input: string): Normalized {
  let text = '';
  const map: number[] = [];
  let lastWasSpace = true; // trims leading whitespace
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    let folded = FOLD[ch] ?? ch.normalize('NFKC').toLowerCase();
    if (/\s/.test(folded)) folded = ' ';
    for (const c of folded) {
      if (c === ' ') {
        if (lastWasSpace) continue;
        lastWasSpace = true;
      } else {
        lastWasSpace = false;
      }
      text += c;
      map.push(i);
    }
  }
  if (text.endsWith(' ')) {
    text = text.slice(0, -1);
    map.pop();
  }
  return { text, map };
}

export function normalize(input: string): string {
  return normalizeWithMap(input).text;
}

/** Word tokens for fuzzy matching: letters/digits runs, keeping $, %, . and , inside numbers. */
export function tokens(input: string): string[] {
  return normalize(input).match(/[$€£]?\d[\d.,]*[%a-z]*|[a-z]+/g) ?? [];
}
