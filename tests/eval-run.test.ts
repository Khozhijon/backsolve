import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PLATEWREN, scriptedModel } from '../src/dev/scripted';
import { MockEngine, type MockReply } from '../src/engine/mock';
import { EngineError, type EngineRequest, type EngineResponse } from '../src/engine/types';
import { readDeck, type PdfJsLike } from '../src/ingest/pdf';
import type { Deck } from '../src/ingest/types';
import { auditOnePrompt, buildOnePromptRequest, ONE_PROMPT_SYSTEM } from '../src/pipeline/one-prompt';
import { FINDING_CATEGORIES } from '../src/schema/finding';
import { defaultConfigs, EVAL_CONFIGS, runDeck, type EvalConfig, type EvalIO, type RowPatch } from '../src/ui/eval-run';
import { deckSlugs, EVAL_SETS, evalSavePlugin } from '../tools/eval-save-plugin';
import { scoreDeck } from '../tools/score.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

// A dev deck only: neither the held-out nor the fresh decks are ever read by tests.
const fixture = new URL('../fixtures/decks/platewren/', import.meta.url);
let deck: Deck;
beforeAll(async () => {
  deck = (await readDeck(pdfjs as unknown as PdfJsLike, new Uint8Array(readFileSync(new URL('deck.pdf', fixture))), 'platewren.pdf')).deck;
});

const item = (patch: object = {}) => ({
  title: 'Runway does not match cash and burn',
  category: 'runway',
  severity: 'high',
  pages: [11],
  quotes: [{ page: 11, quote: deck.pages[10]!.text.split('\n')[0]! }],
  explanation: 'Cash divided by burn gives fewer months.',
  ...patch,
});

/** The scripted pipeline model, which also answers the baseline prompt. */
function engine(baseline: () => MockReply) {
  const scripted = scriptedModel(PLATEWREN);
  return new MockEngine(async (req) => {
    if (req.agent === 'one_prompt') return baseline();
    const res = await scripted.generate(req);
    return { text: res.text, functionCalls: res.functionCalls };
  });
}

function memoryIO() {
  const records = new Map<string, { key: string; response: EngineResponse }[]>();
  const saved = new Map<string, { config: string; replayed: boolean; liveCallsThisSession: number; report: unknown; trace: unknown }>();
  const name = (slug: string, config?: string) => `${slug}${config ? `.${config}` : ''}`;
  const io: EvalIO = {
    recording: async (slug, config) => [...(records.get(name(slug, config)) ?? [])],
    record: async (slug, key, response, config) => {
      records.set(name(slug, config), [...(records.get(name(slug, config)) ?? []), { key, response }]);
    },
    save: async (file, body) => {
      saved.set(file, JSON.parse(JSON.stringify(body)));
      return { ok: true, saved: file };
    },
  };
  return { io, records, saved };
}

const run = async (model: MockEngine, configs: EvalConfig[], mem = memoryIO()) => {
  const rows: [EvalConfig, RowPatch][] = [];
  const done = runDeck({ slug: 'platewren', deck, images: new Map(), configs, saved: new Set(mem.saved.keys()), engine: model, io: mem.io, onRow: (c, p) => rows.push([c, p]) });
  const error = await done.then(() => undefined, (e: Error) => e.message);
  return { ...mem, mem, rows, error };
};

describe('one-prompt baseline', () => {
  it('one request with the text of every slide, the scorer’s categories and no deck text in the instruction', () => {
    const req = buildOnePromptRequest(deck);
    const sent = req.contents[0]!.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('\n');
    expect(req.agent).toBe('one_prompt');
    expect(sent.match(/<deck_page n=/g)).toHaveLength(deck.pageCount);
    for (const c of FINDING_CATEGORIES) expect(ONE_PROMPT_SYSTEM).toContain(`- ${c}:`);
    expect(ONE_PROMPT_SYSTEM).not.toContain('Platewren');
  });

  it('sends the pictures of image-only slides', () => {
    const pictured: Deck = { ...deck, pages: deck.pages.map((p) => (p.page === 2 ? { ...p, imageOnly: true } : p)) };
    const req = buildOnePromptRequest(pictured, new Map([[2, 'abc']]));
    expect(req.contents[0]!.parts.filter((p) => p.kind === 'image')).toHaveLength(1);
  });

  it('answer → report the scorer reads; a quote not on the slide is kept and counted as rejected', async () => {
    const items = [item({ quotes: [item().quotes[0], { page: 11, quote: 'words that are nowhere' }] }), item({ category: 'unsourced', severity: 'low', pages: [4] })];
    const { report, run: trace } = await auditOnePrompt(deck, engine(() => ({ json: { findings: items } })));
    expect(trace.totals.calls).toBe(1);
    expect(report.findings.map((f) => f.id)).toEqual(['F1', 'F2']);
    expect(report.rejected.map((c) => c.quote)).toEqual(['words that are nowhere']);
    const key = JSON.parse(readFileSync(new URL('answer-key.json', fixture), 'utf8'));
    const score = scoreDeck(key, JSON.parse(JSON.stringify({ report, trace })));
    expect(score.findings).toBe(2);
    expect(score.cost.calls).toBe(1);
  });

  it('counts a false flag on a clean item through its quote', async () => {
    const key = { deck: 'platewren', planted: [], clean: [{ id: 'C1', pages: [11], quotes: [item().quotes[0]!.quote] }] };
    const { report, run: trace } = await auditOnePrompt(deck, engine(() => ({ json: { findings: [item()] } })));
    expect(scoreDeck(key, { report, trace }).cleanFlagged).toEqual(['C1']);
  });

  it('asks once to repair a bad answer, then gives up', async () => {
    const asked: EngineRequest[] = [];
    let n = 0;
    const repaired = new MockEngine((req) => {
      asked.push(req);
      return n++ === 0 ? { text: 'not json' } : { json: { findings: [item()] } };
    });
    expect((await auditOnePrompt(deck, repaired)).report.findings).toHaveLength(1);
    expect(asked).toHaveLength(2);
    const hopeless = new MockEngine(() => ({ json: { findings: 'none' } }));
    const out = await auditOnePrompt(deck, hopeless);
    expect(hopeless.calls).toHaveLength(2);
    expect(out.report.clean).toBe(false);
    expect(out.report.notChecked).toHaveLength(1);
    const badPage = new MockEngine(() => ({ json: { findings: [item({ pages: [99] })] } }));
    expect((await auditOnePrompt(deck, badPage)).report.findings).toEqual([]);
    expect(badPage.calls).toHaveLength(2);
  });
});

describe('eval run of one deck', () => {
  const answer = () => ({ json: { findings: [item()] } });

  it('the fresh set defaults to every row; only full and one_prompt call the model', async () => {
    expect(defaultConfigs('fresh')).toEqual(EVAL_CONFIGS);
    expect(defaultConfigs('dev')).toEqual(['rules', 'reader', 'auditor', 'full']);
    expect(defaultConfigs('heldout')).not.toContain('one_prompt');
    const model = engine(answer);
    const { saved, records, error } = await run(model, defaultConfigs('fresh'));
    expect(error).toBeUndefined();
    expect([...saved.keys()].sort()).toEqual(EVAL_CONFIGS.map((c) => `platewren.${c}.json`).sort());
    const full = saved.get('platewren.full.json')!.liveCallsThisSession;
    expect(model.calls).toHaveLength(full + 1);
    expect(saved.get('platewren.one_prompt.json')).toMatchObject({ config: 'one_prompt', replayed: false, liveCallsThisSession: 1 });
    expect(saved.get('platewren.reader.json')).toMatchObject({ replayed: true, liveCallsThisSession: 0 });
    // Its answer is recorded, in its own file.
    expect(records.get('platewren.one_prompt')).toHaveLength(1);
    expect(records.get('platewren')!.every((r) => !r.key.startsWith('one_prompt'))).toBe(true);
  });

  it('one_prompt is live even beside a replayed config, and never answered from the pipeline’s record', async () => {
    const first = await run(engine(answer), ['full']);
    first.saved.clear();
    const model = engine(answer);
    const again = await run(model, ['full', 'one_prompt'], first.mem);
    expect(model.calls.map((c) => c.agent)).toEqual(['one_prompt']);
    expect(again.saved.get('platewren.one_prompt.json')!.liveCallsThisSession).toBe(1);
  });

  it('a baseline cut short by the quota is not saved, and the run stops', async () => {
    const quota = engine(() => ({ error: new EngineError('quota', 'used up') }));
    const { saved, rows, error } = await run(quota, ['full', 'one_prompt']);
    expect(error).toMatch(/Stopped at platewren\.one_prompt \(one_prompt call failed: quota\)/);
    expect([...saved.keys()]).toEqual(['platewren.full.json']);
    expect(rows.at(-1)).toMatchObject(['one_prompt', { status: 'failed' }]);
  });

  it('skips what is already saved', async () => {
    const first = await run(engine(answer), ['one_prompt']);
    const model = engine(answer);
    await run(model, ['one_prompt'], first.mem);
    expect(model.calls).toHaveLength(0);
  });
});

describe('eval dev server', () => {
  const root = mkdtempSync(join(tmpdir(), 'backsolve-eval-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('lists the fresh set from eval/fresh by folder name', () => {
    expect(EVAL_SETS.fresh).toBe('eval/fresh');
    mkdirSync(join(root, 'eval/fresh/demo'), { recursive: true });
    writeFileSync(join(root, 'eval/fresh/demo/deck.pdf'), 'x');
    expect(deckSlugs(root, 'fresh')).toEqual(['demo']);
  });

  it('keeps the baseline’s recorded answers in their own file', () => {
    let handler: ((req: unknown, res: unknown) => void) | undefined;
    const plugin = evalSavePlugin(root) as unknown as { configureServer(s: object): void };
    plugin.configureServer({ middlewares: { use: (_path: string, fn: typeof handler) => (handler = fn) } });
    mkdirSync(join(root, 'eval/results/fresh/r1'), { recursive: true });
    writeFileSync(join(root, 'eval/results/fresh/r1/demo.recording.jsonl'), '{"key":"reader-1","response":{}}\n');
    writeFileSync(join(root, 'eval/results/fresh/r1/demo.one_prompt.recording.jsonl'), '{"key":"one_prompt-1","response":{}}\n');
    const get = (url: string) => {
      let body = '';
      const res = { statusCode: 0, setHeader: () => {}, end: (s: string) => (body = s) };
      handler!({ method: 'GET', url }, res);
      return { status: res.statusCode, body: JSON.parse(body) as { entries?: { key: string }[] } };
    };
    expect(get('/recording?set=fresh&run=r1&slug=demo').body.entries!.map((e) => e.key)).toEqual(['reader-1']);
    expect(get('/recording?set=fresh&run=r1&slug=demo&config=one_prompt').body.entries!.map((e) => e.key)).toEqual(['one_prompt-1']);
    expect(get('/recording?set=fresh&run=r1&slug=demo&config=..').status).toBe(400);
  });
});
