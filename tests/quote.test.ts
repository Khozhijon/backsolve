import { describe, expect, it } from 'vitest';
import { buildPageText } from '../src/ingest/layout';
import type { PageText } from '../src/ingest/types';
import { ClaimSchema, type Claim } from '../src/schema/claim';
import { normalize } from '../src/verify/normalize-text';
import { locateQuote, valueInText, verifyClaim } from '../src/verify/quote';

function page(n: number, lines: string[], imageOnly = false): PageText {
  const p = buildPageText(
    n,
    lines.map((str, i) => ({ str, transform: [14, 0, 0, 14, 40, 500 - i * 30], width: str.length * 7, height: 14 })),
    { view: [0, 0, 960, 540] },
  );
  return imageOnly ? { ...p, imageOnly: true } : p;
}

const claim = (over: Partial<Claim>): Claim =>
  ClaimSchema.parse({
    id: 'c1',
    page: 1,
    quote: '$1.2M ARR',
    statement: 'ARR is $1.2M',
    kind: 'revenue',
    metric: 'arr',
    value: 1_200_000,
    unit: 'usd',
    period: null,
    source: null,
    from: 'text',
    ...over,
  });

const deck = [
  page(1, ['Traction', '$1.2M ARR as of Q3 2026', 'Monthly churn 4% across 140 customers']),
  page(2, ['Unit economics', 'LTV:CAC 9.1× on a $610 CAC']),
  page(3, ['Revenue by quarter (chart)'], true),
];

describe('normalize', () => {
  it('folds case, dashes, curly quotes, × and whitespace', () => {
    expect(normalize('  LTV:CAC  9.1× – “Seed”  ')).toBe('ltv:cac 9.1x - "seed"');
  });
});

describe('locateQuote', () => {
  it('finds exact quotes with offsets into the original text', () => {
    const loc = locateQuote(deck[0]!, '$1.2m  arr');
    expect(loc?.status).toBe('exact');
    expect(deck[0]!.text.slice(loc!.start, loc!.end)).toBe('$1.2M ARR');
  });

  it('accepts a near-verbatim quote as fuzzy, but not a short one', () => {
    const loc = locateQuote(deck[0]!, 'Monthly churn of 4% across 140 customers');
    expect(loc?.status).toBe('fuzzy');
    expect(loc!.score).toBeGreaterThanOrEqual(0.8);
    expect(locateQuote(deck[0]!, '$1.3M ARR')).toBeNull();
  });

  it('never fuzzy-matches when a number differs, however close the words are', () => {
    expect(locateQuote(deck[0]!, 'Monthly churn 5% across 140 customers')).toBeNull();
    expect(locateQuote(deck[0]!, 'Monthly churn 4% across 150 customers')).toBeNull();
  });
});

describe('verifyClaim', () => {
  it('verifies an exact quote whose value is in it', () => {
    expect(verifyClaim(claim({}), deck)).toMatchObject({ status: 'exact', page: 1 });
  });

  it('rejects a quote that is not on the slide', () => {
    expect(verifyClaim(claim({ quote: '$1.5M ARR', value: 1_500_000 }), deck)).toMatchObject({
      status: 'rejected',
      reason: 'quote_not_on_page',
    });
  });

  it('rejects a value the model derived instead of reading (value grounding)', () => {
    // Quote is real, but 1.15M is not written in it.
    expect(verifyClaim(claim({ value: 1_150_000 }), deck)).toMatchObject({ status: 'rejected', reason: 'value_not_in_quote' });
  });

  it('accepts percent as 4 or 0.04', () => {
    const q = 'Monthly churn 4% across 140 customers';
    expect(verifyClaim(claim({ quote: q, metric: 'churn_monthly', value: 4, unit: 'percent' }), deck).status).toBe('exact');
    expect(verifyClaim(claim({ quote: q, metric: 'churn_monthly', value: 0.04, unit: 'percent' }), deck).status).toBe('exact');
  });

  it('finds a quote on the neighbouring page and reports the real page', () => {
    const v = verifyClaim(claim({ page: 1, quote: 'LTV:CAC 9.1x', metric: 'ltv_cac', value: 9.1, unit: 'multiple' }), deck);
    expect(v).toMatchObject({ status: 'exact', page: 2 });
  });

  it('marks chart numbers on an image-only page as visual, still value-grounded against the quote', () => {
    const c = claim({ page: 3, quote: 'Q4 revenue $310K', metric: 'revenue_quarterly', value: 310_000, from: 'image' });
    expect(verifyClaim(c, deck)).toMatchObject({ status: 'visual', page: 3 });
    expect(verifyClaim({ ...c, value: 400_000 }, deck)).toMatchObject({ status: 'rejected', reason: 'value_not_in_quote' });
  });

  it('does not allow "visual" on a text page, whatever the model says it read it from', () => {
    const c = claim({ page: 1, quote: 'ARR $2M', value: 2_000_000, from: 'image' });
    expect(verifyClaim(c, deck)).toMatchObject({ status: 'rejected', reason: 'quote_not_on_page' });
    const textOnly = claim({ page: 1, quote: 'ARR $2M', value: 2_000_000, from: 'text' });
    expect(verifyClaim(textOnly, deck)).toMatchObject({ status: 'rejected', reason: 'quote_not_on_page' });
  });

  it('allows non-numeric claims without a value', () => {
    const c = claim({ quote: 'as of Q3 2026', metric: 'as_of', value: null, unit: 'none', kind: 'other' });
    expect(verifyClaim(c, deck).status).toBe('exact');
  });
});

describe('valueInText', () => {
  it('matches scaled and ranged values', () => {
    expect(valueInText(10_000_000, 'usd', 'raising $10–20M')).toBe(true);
    expect(valueInText(20_000_000, 'usd', 'raising $10–20M')).toBe(true);
    expect(valueInText(15_000_000, 'usd', 'raising $10–20M')).toBe(false);
  });
});
