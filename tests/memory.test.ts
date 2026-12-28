import { describe, expect, it } from 'vitest';
import type { PageText } from '../src/ingest/types';
import { Notebook } from '../src/memory/notebook';
import { compareVersions, deckOverlap, fingerprint, previousVersion } from '../src/memory/versions';
import type { Report } from '../src/pipeline/pipeline';
import type { Finding } from '../src/schema/finding';

const f = (category: Finding['category'], title: string): Finding => ({ id: title, category, severity: 'high', origin: 'rules', verdict: 'inconsistent', title, explanation: '', claimIds: [], pages: [1], working: [], implied: [], grounded: true });
const report = (sha: string, values: number[], findings: Finding[]): Report =>
  ({ deck: { name: `${sha}.pdf`, pages: 3, sha256: sha }, claims: values.map((value, i) => ({ id: `c${i}`, value })), findings }) as unknown as Report;

const v1 = report('a', [1, 2, 3, 4, 5, 6], [f('runway', 'Runway does not match'), f('bottom_up_market', 'Market size does not multiply out')]);
const v2 = report('b', [1, 2, 3, 4, 5, 7], [f('bottom_up_market', 'Market size does not multiply out'), f('share_sum', 'Use of funds does not add up')]);

describe('versions of one deck', () => {
  it('recognises a new version by its figures, not its file name', () => {
    const other = report('c', [100, 200, 300, 400, 500], []);
    expect(deckOverlap(v1, v2)).toBeCloseTo(5 / 6);
    expect(previousVersion(v2, [{ report: other, savedAt: 3 }, { report: v1, savedAt: 1 }, { report: v2, savedAt: 2 }])?.report).toBe(v1);
    expect(previousVersion(other, [{ report: v1, savedAt: 1 }])).toBeUndefined();
  });

  it('says what was fixed, what is still there and what is new', () => {
    // Neither finding cites a claim or a stated figure here, so nothing shows the runway one was mended.
    const d = compareVersions(v1, v2, [{ page: 1, text: 'new slide text' }] as PageText[]);
    expect(d.fixed).toEqual([]);
    expect(d.notFound.map((x) => x.category)).toEqual(['runway']);
    expect(d.still.map((x) => x.category)).toEqual(['bottom_up_market']);
    expect(d.added.map((x) => x.category)).toEqual(['share_sum']);
  });

  it('gives a problem the same name when its slides move', () => {
    expect(fingerprint(f('cross_slide_conflict', 'Slides 3 and 6 do not agree'))).toBe(fingerprint(f('cross_slide_conflict', 'Slides 4 and 7 do not agree')));
  });
});

describe('the notebook', () => {
  it('keeps notes per deck and problem, and survives broken storage', () => {
    const map = new Map<string, string>();
    const book = new Notebook({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) });
    book.write('a', 'p', { setAside: 'different dates' });
    expect(book.read('a', 'p').setAside).toBe('different dates');
    expect(book.read('b', 'p')).toEqual({});
    const broken = new Notebook({ getItem: () => '{', setItem: () => { throw new Error('full'); } });
    expect(broken.read('a', 'p')).toEqual({});
    expect(() => broken.write('a', 'p', {})).not.toThrow();
  });
});
