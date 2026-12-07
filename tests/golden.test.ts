import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { noLiveEngine, RecordingEngine } from '../src/engine/recording';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import { auditDeck } from '../src/pipeline/pipeline';
import type { GoldenFile } from '../src/ui/golden';
import { rehearse, type RehearsalTurn } from '../src/agents/investor';
import { compareVersions, fingerprint, previousVersion } from '../src/memory/versions';
import { SAMPLE_ANSWERS, type RehearsalFile } from '../src/ui/sample-rehearsal';
import { PIPELINE_VERSION } from '../src/version';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

/**
 * Every recording in fixtures/golden must replay to a finished audit with no live call. It fails after a
 * prompt, tool or pipeline-version change, on purpose: record the sample again with the eval runner.
 */
const dir = new URL('../fixtures/golden/', import.meta.url);
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : [];

/** A sample deck lives with the other decks, or with the later drafts (which the eval never runs). */
const deckUrl = (slug: string) => {
  const first = new URL(`../fixtures/decks/${slug}/deck.pdf`, import.meta.url);
  return existsSync(first) ? first : new URL(`../fixtures/versions/${slug}/deck.pdf`, import.meta.url);
};

async function replay(slug: string) {
  const g = JSON.parse(readFileSync(new URL(`${slug}.json`, dir), 'utf8')) as GoldenFile;
  const { deck } = await readDeck(pdfjs as unknown as PdfJsLike, new Uint8Array(readFileSync(deckUrl(slug))), `${slug}.pdf`);
  const engine = new RecordingEngine(noLiveEngine('firebase', g.model), g.recording);
  const out = await auditDeck(deck, engine, { asOfYear: new Date(g.recordedAt).getFullYear() });
  return { ...out, deck, golden: g, engine };
}

describe('golden recordings (replay of real model answers)', () => {
  it('only holds recordings of bundled sample decks', () => {
    for (const f of files) expect(existsSync(deckUrl(f.replace(/\.json$/, '')))).toBe(true);
  });

  it.each(files)('%s replays to a finished audit with no live call', async (file) => {
    const { report, run, golden, engine } = await replay(file.replace(/\.json$/, ''));
    expect(golden.pipelineVersion).toBe(PIPELINE_VERSION);
    expect(run.calls.filter((c) => c.status !== 'ok')).toEqual([]);
    expect(run.status).toBe('done');
    expect(report!.model).toBe(golden.model);
    expect(engine.live).toBe(0);
  });

  it('the second Platewren draft reads as the same deck: 4 fixed, 2 still there, 1 new', async () => {
    const first = (await replay('platewren')).report!;
    const second = (await replay('platewren-v2')).report!;
    expect(previousVersion(second, [{ report: first, savedAt: 1 }])).toBeDefined();
    const diff = compareVersions(first, second);
    expect([diff.fixed.length, diff.still.length, diff.added.length]).toEqual([4, 2, 1]);
  });

  it('the question on the home page is the one in the Platewren recording, word for word', () => {
    const app = readFileSync(new URL('../src/ui/App.tsx', import.meta.url), 'utf8');
    const shown = /<strong>An investor will ask:<\/strong> (.+)/.exec(app)![1]!.trim();
    const recording = readFileSync(new URL('platewren.json', dir), 'utf8');
    expect(recording).toContain(JSON.stringify(shown).slice(1, -1));
  });

  it.each(Object.keys(SAMPLE_ANSWERS))('every suggested answer for %s replays with no live call', async (slug) => {
    const saved = JSON.parse(readFileSync(new URL(`rehearsal/${slug}.json`, dir), 'utf8')) as RehearsalFile;
    expect(saved.pipelineVersion).toBe(PIPELINE_VERSION);
    const { report, deck } = await replay(slug);
    const engine = new RecordingEngine(noLiveEngine('firebase', saved.model), saved.recording);
    const answers = SAMPLE_ANSWERS[slug]!;
    for (const a of answers) {
      const finding = report!.findings.find((f) => fingerprint(f) === a.problem)!;
      expect(finding, a.problem).toBeDefined();
      const question = report!.questions.find((q) => q.findingIds.includes(finding.id))!.question;
      const history: RehearsalTurn[] = [];
      // A second-turn answer follows the first suggestion for the same problem.
      const before = answers.filter((x) => x.problem === a.problem && x.turn < a.turn).slice(0, a.turn);
      for (const said of [...before, a]) {
        const out = await rehearse({ finding, question, claims: report!.claims, pages: deck.pages, answer: said.answer, history }, engine);
        expect(out.error, said.answer).toBeUndefined();
        expect(out.turn!.byCode).toBe(false);
        history.push(out.turn!);
      }
    }
    expect(engine.live).toBe(0);
  });
});
