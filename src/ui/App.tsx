import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import lessonmoorUrl from '../../fixtures/decks/lessonmoor/deck.pdf?url';
import platewrenUrl from '../../fixtures/decks/platewren/deck.pdf?url';
import siltbeaconUrl from '../../fixtures/decks/siltbeacon/deck.pdf?url';
import { noLiveEngine, RecordingEngine } from '../engine/recording';
import { browserCache, type CachedAudit, type CacheKeyParts } from '../cache/report-cache';
import { TokenBucket } from '../orchestrator/rate-limit';
import type { RunResult } from '../orchestrator/runner';
import { auditDeck, type Report } from '../pipeline/pipeline';
import { PIPELINE_VERSION } from '../version';
import { engineChoices, type EngineChoice } from './engines';
import { loadGolden } from './golden';
import { loadDeckFile, loadSample, type LoadedDeck } from './load-deck';
import { ReportView } from './ReportView';
import { initialRunState, reduceRun, RunView, type RunState } from './RunView';
import type { Slides } from './SlideThumbs';

type Phase =
  | { kind: 'idle' }
  | { kind: 'loading'; name: string }
  | { kind: 'running'; state: RunState }
  | { kind: 'report'; report: Report; run: RunResult; fromCache: boolean; engineNote?: string; reopened?: boolean }
  | { kind: 'error'; message: string };

/** Our own fictional dev decks, bundled as samples. */
const SAMPLES = [
  { name: 'platewren.pdf', url: platewrenUrl, blurb: 'Fintech seed deck with planted math errors' },
  { name: 'siltbeacon.pdf', url: siltbeaconUrl, blurb: 'Agtech deck with a hidden line aimed at AI' },
  { name: 'lessonmoor.pdf', url: lessonmoorUrl, blurb: 'Edtech deck whose numbers add up' },
];

/** One limiter for the whole tab, so two audits in a row share the quota. */
const limiter = new TokenBucket();
const cache = browserCache();

export function App() {
  const engines = useMemo(engineChoices, []);
  const [engine, setEngine] = useState<EngineChoice | undefined>(engines[0]);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [recent, setRecent] = useState<CachedAudit[]>([]);
  const [now, setNow] = useState(Date.now());
  const abort = useRef<AbortController | null>(null);
  /** True while a recording is replayed: it makes no call, so nothing paces it. */
  const replaying = useRef(false);
  /** Thumbnails of the deck read last; shown only on a report for the same file (same SHA-256). */
  const [slides, setSlides] = useState<Slides | undefined>();

  useEffect(() => {
    void cache.recent().then(setRecent);
  }, [phase.kind]);

  useEffect(() => {
    if (phase.kind !== 'running') return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [phase.kind]);

  /** `sample`: the id of a bundled sample deck; when a recording of real answers exists for it, it is replayed instead of calling the model. */
  async function start(load: () => Promise<LoadedDeck>, name: string, sample?: string) {
    if (!engine) return;
    setPhase({ kind: 'loading', name });
    try {
      const { deck, images, thumbs } = await load();
      setSlides(undefined);
      void thumbs.then((t) => setSlides({ deck, thumbs: t }));
      const golden = sample ? await loadGolden(sample) : undefined;
      const eng = golden ? new RecordingEngine(noLiveEngine('firebase', golden.model), golden.recording) : await engine.create();
      const note = golden ? `Replayed from a recording of real answers by ${golden.model} (${golden.recordedAt.slice(0, 10)}). No live call was made; a deck you upload is audited live.` : engine.note;
      // A replay uses the year it was recorded in: the year is part of the requests, and judging runs into 2027.
      const opts = { asOfYear: golden ? new Date(golden.recordedAt).getFullYear() : new Date().getFullYear(), ...(images.size ? { images } : {}) };
      const parts: CacheKeyParts = { sha256: deck.sha256, engine: golden ? `replay:${eng.id}` : eng.id, model: eng.model, pipelineVersion: PIPELINE_VERSION, opts };
      const hit = await cache.get(parts);
      if (hit) {
        setPhase({ kind: 'report', report: hit.report, run: hit.run, fromCache: true, engineNote: note });
        return;
      }
      let state = initialRunState(deck.name, deck.pageCount, golden ? `Recording (${golden.model})` : engine.label, Date.now());
      setPhase({ kind: 'running', state });
      abort.current = new AbortController();
      replaying.current = Boolean(golden);
      const { report, run } = await auditDeck(deck, eng, opts, {
        ...(golden ? {} : { limiter }),
        signal: abort.current.signal,
        onEvent: (e) => {
          state = reduceRun(state, e);
          setPhase({ kind: 'running', state });
        },
      });
      abort.current = null;
      if (!report) {
        setPhase({ kind: 'error', message: run.status === 'cancelled' ? 'Audit stopped.' : 'The audit did not finish. See the steps above for what failed.' });
        return;
      }
      await cache.put(parts, report, run);
      setPhase({ kind: 'report', report, run, fromCache: false, engineNote: note });
    } catch (err) {
      setPhase({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }

  const onFile = (file: File | undefined) => {
    if (file) void start(() => loadDeckFile(file), file.name);
  };

  return (
    <main class="page">
      <header class="top">
        <span class="brand">▣ Backsolve</span>
        {engines.length > 0 && (
          <label class="small">
            Engine{' '}
            <select value={engine?.id} onChange={(e) => setEngine(engines.find((x) => x.id === (e.target as HTMLSelectElement).value))}>
              {engines.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </header>

      {(phase.kind === 'idle' || phase.kind === 'error' || phase.kind === 'loading') && (
        <>
          <section class="hero">
            <h1>The math audit for pitch decks.</h1>
            <p>Every number traced to its slide. Every formula recomputed by code.</p>
          </section>
          {!engine ? (
            <p class="note">The live model is being connected. Audits open here as soon as it is.</p>
          ) : (
            <>
              <label
                class="drop"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  onFile(e.dataTransfer?.files[0]);
                }}
              >
                <input type="file" accept="application/pdf,.pdf" aria-label="Choose a pitch deck PDF" onChange={(e) => onFile((e.target as HTMLInputElement).files?.[0])} />
                <strong>{phase.kind === 'loading' ? `Reading ${phase.name}…` : 'Drop a pitch deck (PDF) here or choose a file'}</strong>
                <span class="muted small">Up to 30 slides. The PDF is read in your browser; only slide text and images go to the model.</span>
              </label>
              <div class="samples">
                <span class="muted small">Or try a sample (fictional companies):</span>
                {SAMPLES.map((s) => (
                  <button key={s.name} type="button" class="btn ghost" title={s.blurb} disabled={phase.kind === 'loading'} onClick={() => void start(() => loadSample(s.url, s.name), s.name, s.name.replace('.pdf', ''))}>
                    {s.name.replace('.pdf', '')}
                  </button>
                ))}
              </div>
              <p class="note small">{engine.note}</p>
            </>
          )}
          {phase.kind === 'error' && (
            <p class="error" role="alert">
              {phase.message}
            </p>
          )}
          {recent.length > 0 && (
            <section class="recent">
              <h3>Recent audits in this browser</h3>
              <ul>
                {recent.map((r) => (
                  <li key={r.key}>
                    <button type="button" class="link" onClick={() => setPhase({ kind: 'report', report: r.report, run: r.run, fromCache: true, reopened: true })}>
                      {r.deckName}
                    </button>{' '}
                    <span class="muted small">
                      {r.report.counts.high} high · {r.report.counts.medium} medium · {new Date(r.savedAt).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}

      {phase.kind === 'running' && <RunView state={phase.state} now={now} pacingMs={replaying.current ? 0 : limiter.waitMs()} onStop={() => abort.current?.abort(new Error('Stopped by you'))} />}

      {phase.kind === 'report' && (
        <ReportView
          report={phase.report}
          run={phase.run}
          fromCache={phase.fromCache}
          reopened={phase.reopened === true}
          {...(phase.engineNote ? { engineNote: phase.engineNote } : {})}
          {...(slides && slides.deck.sha256 === phase.report.deck.sha256 ? { slides } : {})}
          onBack={() => setPhase({ kind: 'idle' })} />
      )}

      <footer class="foot">
        pipeline {PIPELINE_VERSION} · <a href="https://github.com/Khozhijon">Khozhijon</a>
      </footer>
    </main>
  );
}
