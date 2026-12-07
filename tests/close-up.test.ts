import { describe, expect, it } from 'vitest';
import type { HighlightBox } from '../src/ui/highlights';
import { closeUp } from '../src/ui/SlideThumbs';

const page = { width: 960, height: 540 };
const box = (x: number, y: number, w = 60, h = 14, kind: HighlightBox['kind'] = 'quote'): HighlightBox => ({ x, y, w, h, kind, offPage: false });

describe('closeUp', () => {
  it('frames the quoted numbers with context and stays on the slide', () => {
    const z = closeUp([box(880, 10)], page)!;
    expect(z.w).toBeCloseTo(960 * 0.22);
    expect(z.x + z.w).toBeLessThanOrEqual(960);
    expect(z.y).toBe(0);
  });

  it('gives up when the numbers are spread across the slide', () => {
    expect(closeUp([box(20, 20), box(800, 500)], page)).toBeUndefined();
  });

  it('has nothing to enlarge without a quoted number', () => {
    expect(closeUp([box(20, 20, 60, 10, 'hidden')], page)).toBeUndefined();
  });
});
