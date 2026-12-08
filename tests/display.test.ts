import { describe, expect, it } from 'vitest';
import { replyText, verdictWords } from '../src/agents/display';
import type { AnswerFigure } from '../src/agents/figures';

const figure = (value: number, status: AnswerFigure['status']): AnswerFigure => ({ raw: String(value), value, status, pages: [], material: true });
const market = { pages: [4], implied: [{ key: 'implied_market', label: '', value: 475_080_000, unit: 'money' as const, deckValue: 575_000_000 }] };

describe('how a rehearsal turn is worded', () => {
  it('says "right" when the founder gives the figure the slide should have shown', () => {
    expect(verdictWords({ outcome: 'fix_slide', figures: [figure(475_000_000, 'computed')] }, market)).toBe('Right: now fix slide 4');
  });

  it('keeps the verdict for a new figure or another outcome', () => {
    expect(verdictWords({ outcome: 'fix_slide', figures: [figure(260_000, 'new')] }, market)).toBe('Not enough yet: the slide has to show it');
    expect(verdictWords({ outcome: 'does_not_hold', figures: [figure(475_000_000, 'computed')] }, market)).toBe('That does not hold up yet');
  });

  it('does not ask the same thing twice', () => {
    expect(replyText({ reply: 'Fixing slide 4 to $475M corrects the arithmetic, but what does that change about your SOM?', followUp: 'How does it affect your SOM?' })).toBe('Fixing slide 4 to $475M corrects the arithmetic.');
    expect(replyText({ reply: 'Slide 4 gives $475.08M. What changes?', followUp: 'What changes?' })).toBe('Slide 4 gives $475.08M.');
    expect(replyText({ reply: 'Where is that from?', followUp: 'Which source?' })).toBe('Where is that from?');
    expect(replyText({ reply: 'What changes, then?', followUp: '' })).toBe('What changes, then?');
  });
});
