import { useMemo, useState } from 'preact/hooks';
import type { EngineResponse } from '../engine/types';
import { TokenBucket } from '../orchestrator/rate-limit';
import { PIPELINE_VERSION } from '../version';
import { engineChoices } from './engines';
import { defaultConfigs, EVAL_AS_OF_YEAR, EVAL_CONFIGS, runDeck, type EvalConfig, type EvalIO, type EvalSet, type RowPatch } from './eval-run';
import { loadSample } from './load-deck';

/**
 * Dev-only eval runner (`npm run dev`, then `?eval`). Runs every deck of a set
 * through each chosen config with the chosen engine and saves
 * `{report, trace, config}` per run to eval/results/<set>/<run>/ through the
 * dev server. Then: `node tools/score.mjs --keys <set folder> --results eval/results/<set>/<run>`.
 *
 * Live calls are scarce (the free Gemini tier is about 20 a day per model), so each deck is run live
 * once, in the largest chosen ablation config, and every answer is saved at once to `<deck>.recording.jsonl`.
 * The smaller configs (the ablation rows) replay that record with no live call: they are prefixes of
 * the full pipeline, so their requests are identical. The `one_prompt` baseline is one more live call per
 * deck, recorded in its own file. A run cut short by the quota or the service is not saved; running again
 * with the same label skips saved configs and reuses recorded answers.
 *
 * The page shows counts and ids only, never slide text or finding wording, so
 * running the held-out set does not expose its contents to whoever drives it.
 */

type Row = { slug: string; config: EvalConfig } & (RowPatch | { status: 'waiting'; calls?: never; seconds?: never; counts?: never; note?: never });

export function EvalView() {
  const engines = useMemo(engineChoices, []);
  const [engineId, setEngineId] = useState(engines[0]?.id ?? '');
  const [set, setSet] = useState<EvalSet>('dev');
  const [runLabel, setRunLabel] = useState('run1');
  const [configs, setConfigs] = useState<EvalConfig[]>(defaultConfigs('dev'));
  const [confirmOnce, setConfirmOnce] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const canRun = !busy && engineId && configs.length > 0 && /^[a-z0-9][a-z0-9-]{0,40}$/.test(runLabel) && (set !== 'heldout' || (confirmOnce && engineId === 'firebase-pinned'));

  async function run() {
    const engine = engines.find((e) => e.id === engineId);
    if (!engine) return;
    setBusy(true);
    setError('');
    try {
      const list = (await (await fetch(`/__eval/decks?set=${set}`)).json()) as { slugs: string[] };
      // `?eval&decks=a,b` picks and orders decks, so scarce calls go to the most needed one first. Held-out always runs whole.
      const wanted = set !== 'heldout' ? new URLSearchParams(location.search).get('decks')?.split(',') : undefined;
      const slugs = wanted ? wanted.filter((s) => list.slugs.includes(s)) : list.slugs;
      const chosen = EVAL_CONFIGS.filter((c) => configs.includes(c));
      let table: Row[] = slugs.flatMap((slug) => chosen.map((config) => ({ slug, config, status: 'waiting' as const })));
      setRows(table);
      // One limiter for the whole run (shared quota).
      const limiter = new TokenBucket();
      const base = `set=${set}&run=${runLabel}`;
      const saved = new Set(((await (await fetch(`/__eval/saved?${base}`)).json()) as { files: string[] }).files);
      const post = (url: string, body: object) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const of = (slug: string, config?: string) => `${base}&slug=${slug}${config ? `&config=${config}` : ''}`;
      const io: EvalIO = {
        recording: async (slug, config) => ((await (await fetch(`/__eval/recording?${of(slug, config)}`)).json()) as { entries: { key: string; response: EngineResponse }[] }).entries,
        record: async (slug, key, response, config) => {
          const r = await post(`/__eval/record?${of(slug, config)}`, { key, response });
          if (!r.ok) throw new Error('could not save a recorded answer; stopping so no live answer is lost');
        },
        save: async (file, body) => {
          const res = await post(`/__eval/save?${base}&file=${file}`, body);
          return { ok: res.ok, ...((await res.json()) as { saved?: string; error?: string }) };
        },
      };
      for (const slug of slugs) {
        const { deck, images } = await loadSample(`/__eval/deck?set=${set}&slug=${slug}`, `${slug}.pdf`);
        const onRow = (config: EvalConfig, patch: RowPatch) => {
          table = table.map((r) => (r.slug === slug && r.config === config ? { slug, config, ...patch } : r));
          setRows(table);
        };
        await runDeck({ slug, deck, images, configs: chosen, saved, engine: await engine.create(), io, limiter, onRow });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main class="page">
      <header class="top">
        <span class="brand">▣ Backsolve · eval runner (dev only)</span>
      </header>
      <section class="eval">
        <p class="note small">
          Shows counts and ids only. Pipeline {PIPELINE_VERSION}, as-of year {EVAL_AS_OF_YEAR}. Results are saved to <code>eval/results/{set}/{runLabel}/</code> and never overwritten.
        </p>
        <div class="eval-form">
          <label>
            Engine{' '}
            <select value={engineId} onChange={(e) => setEngineId((e.target as HTMLSelectElement).value)}>
              {engines.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Deck set{' '}
            <select value={set} onChange={(e) => {
              const next = (e.target as HTMLSelectElement).value as EvalSet;
              setSet(next);
              setConfigs(defaultConfigs(next));
            }}>
              <option value="dev">dev (fixtures/decks)</option>
              <option value="heldout">held-out (eval/heldout)</option>
              <option value="fresh">fresh (eval/fresh)</option>
              <option value="real">real public decks (../real-decks)</option>
            </select>
          </label>
          <label>
            Run label <input value={runLabel} onInput={(e) => setRunLabel((e.target as HTMLInputElement).value)} size={10} />
          </label>
          <fieldset>
            <legend>Configs</legend>
            {EVAL_CONFIGS.map((c) => (
              <label key={c}>
                <input type="checkbox" checked={configs.includes(c)} onChange={(e) => setConfigs((e.target as HTMLInputElement).checked ? EVAL_CONFIGS.filter((x) => x === c || configs.includes(x)) : configs.filter((x) => x !== c))} /> {c}
              </label>
            ))}
          </fieldset>
          {set === 'heldout' && (
            <label class="warn">
              <input type="checkbox" checked={confirmOnce} onChange={(e) => setConfirmOnce((e.target as HTMLInputElement).checked)} /> This is the single held-out run on the frozen pipeline and the live engine (PREREGISTRATION rule 2).
            </label>
          )}
          <button type="button" class="btn" disabled={!canRun} onClick={() => void run()}>
            {busy ? 'Running…' : 'Run'}
          </button>
        </div>
        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        {rows.length > 0 && (
          <table class="trace eval-table">
            <thead>
              <tr>
                <th scope="col">Deck</th>
                <th scope="col">Config</th>
                <th scope="col">Status</th>
                <th scope="col">Calls</th>
                <th scope="col">Seconds</th>
                <th scope="col">Findings</th>
                <th scope="col">Saved to</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.slug}.${r.config}`} class={r.status === 'failed' ? 'error' : ''}>
                  <td>{r.slug}</td>
                  <td>{r.config}</td>
                  <td>{r.status}</td>
                  <td>{r.calls ?? ''}</td>
                  <td>{r.seconds ?? ''}</td>
                  <td>{r.counts ?? ''}</td>
                  <td>{r.note ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
