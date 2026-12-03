import { describe, expect, it } from 'vitest';
import { parseWrittenProduct } from '../src/verify/equation';

describe('parseWrittenProduct', () => {
  it('reads count × price = total in either order, ignoring a headline figure and bracketed asides', () => {
    expect(parseWrittenProduct('$575M\n214,000 independent restaurants in\nour 12 metros × $2,220 annual\nARPU = $575M')).toMatchObject({ counts: [214000, 12], price: 2220, claimed: 575e6, monthly: false });
    expect(parseWrittenProduct('$600 per seat × 1.2 million seats = $720M')).toMatchObject({ counts: [1.2e6], price: 600, claimed: 720e6 });
    expect(parseWrittenProduct('10,700 restaurants (5% of metro independents) × $2,220 = $24M')).toMatchObject({ counts: [10700] });
    expect(parseWrittenProduct('40,000 clinics x $99/month = $47.5M a year')).toMatchObject({ counts: [40000], price: 99, monthly: true });
  });

  it('gives up when the sentence is not a plain count × price', () => {
    for (const q of [
      '$575M market',
      '214,000 restaurants × $2,220',
      '$29 × 12 months × 10,000 users = $3.48M',
      '40% of 214,000 restaurants × $2,220 = $190M',
      '$20M revenue × 3x = $60M',
      '1,000 × 2,000 = $2M',
    ]) {
      expect(parseWrittenProduct(q), q).toBeNull();
    }
  });
});
