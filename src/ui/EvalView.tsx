import { useMemo, useState } from 'preact/hooks';
import { TokenBucket } from '../orchestrator/rate-limit';
import { ABLATION, auditDeck, type AblationConfig } from '../pipeline/pipeline';
import { PIPELINE_VERSION } from '../version';
import { engineChoices } from './engines';
import { loadSample } from './load-deck';

/**
 * Dev-only eval runner (`npm run dev`, then `?eval`). Runs every deck of a set
 * through each ablation config with the chosen engine and saves
 * `{report, trace, config}` per run to eval/results/<set>/<run>/ through the
 * dev server. Then: `node tools/score.mjs --keys <set folder> --results eval/results/<set>/<run>`.
 *
 * The page shows counts and ids only, never slide text or finding wording, so
 * running the held-out set does not expose its contents to whoever drives it.
 */

const CONFIGS = Object.keys(ABLATION) as AblationConfig[];
/** Fixed so a re-run months later scores the same way (runway and "as of" checks use it). */
const EVAL_AS_OF_YEAR = 2026;

interface Row {
  slug: string;
  config: AblationConfig;
  status: 'waiting' | 'running' | 'saved' | 'failed';
  calls?: number;
  seconds?: number;
  counts?: string;
  note?: string;
}

export function EvalView() {
  const engines = useMemo(engineChoices, []);
  const [engineId, setEngineId] = useState(engines[0]?.id ?? '');
  const [set, setSet] = useState<'dev' | 'heldout'>('dev');
  const [runLabel, setRunLabel] = useState('run1');
  const [configs, setConfigs] = useState<AblationConfig[]>(CONFIGS);
  const [confirmOnce, setConfirmOnce] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const canRun = !busy && engineId && configs.length > 0 && /^[a-z0-9][a-z0-9-]{0,40}$/.test(runLabel) && (set !== 'heldout' || confirmOnce);

  async function run() {
    const engine = engines.find((e) => e.id === engineId);
    if (!engine) return;
    setBusy(true);
    setError('');
    try {
      const list = (await (await fetch(`/__eval/decks?set=${set}`)).json()) as { slugs: string[] };
      let table: Row[] = list.slugs.flatMap((slug) => configs.map((config) => ({ slug, config, status: 'waiting' as const })));
      setRows(table);
      const update = (i: number, patch: Partial<Row>) => {
        table = table.map((r, j) => (j === i ? { ...r, ...patch } : r));
        setRows(table);
      };
      // One limiter for the whole run (shared quota), but a fresh engine per audit, as in the app.
      const limiter = new TokenBucket();
      let i = 0;
      for (const slug of list.slugs) {
        const { deck, images } = await loadSample(`/__eval/deck?set=${set}&slug=${slug}`, `${slug}.pdf`);
        for (const config of configs) {
          update(i, { status: 'running' });
          const eng = await engine.create();
          const opts = { asOfYear: EVAL_AS_OF_YEAR, ...(images.size ? { images } : {}), ...ABLATION[config] };
          const { report, run } = await auditDeck(deck, eng, opts, { limiter });
          const base = { calls: run.totals.calls, seconds: Math.round(run.totals.ms / 100) / 10 };
          if (!report) {
            update(i, { ...base, status: 'failed', note: run.status });
          } else {
            const res = await fetch(`/__eval/save?set=${set}&run=${runLabel}&file=${slug}.${config}.json`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ config, report, trace: run, opts: { asOfYear: EVAL_AS_OF_YEAR, ...ABLATION[config] }, engine: eng.id, model: eng.model, pipelineVersion: PIPELINE_VERSION }),
            });
            const saved = (await res.json()) as { saved?: string; error?: string };
            update(i, {
              ...base,
              status: res.ok ? 'saved' : 'failed',
              counts: `${report.counts.high} H · ${report.counts.medium} M · ${report.counts.low} L`,
              note: saved.saved ?? saved.error ?? '',
            });
          }
          i++;
        }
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
            <select value={set} onChange={(e) => setSet((e.target as HTMLSelectElement).value as 'dev' | 'heldout')}>
              <option value="dev">dev (fixtures/decks)</option>
              <option value="heldout">held-out (eval/heldout)</option>
            </select>
          </label>
          <label>
            Run label <input value={runLabel} onInput={(e) => setRunLabel((e.target as HTMLInputElement).value)} size={10} />
          </label>
          <fieldset>
            <legend>Configs</legend>
            {CONFIGS.map((c) => (
              <label key={c}>
                <input type="checkbox" checked={configs.includes(c)} onChange={(e) => setConfigs((e.target as HTMLInputElement).checked ? CONFIGS.filter((x) => x === c || configs.includes(x)) : configs.filter((x) => x !== c))} /> {c}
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
