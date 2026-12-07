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
  | { kind: 'report'; report: Report; run: RunResult; fromCache: boolean; sample?: boolean; engineNote?: string; reopened?: boolean }
  | { kind: 'error'; message: string };

/** Our own fictional dev decks, bundled as samples. */
const SAMPLES = [
  { name: 'platewren.pdf', url: platewrenUrl, company: 'Platewren', what: 'Restaurant fintech, seed round', shows: 'Numbers that do not multiply out' },
  { name: 'siltbeacon.pdf', url: siltbeaconUrl, company: 'Siltbeacon', what: 'Farm technology', shows: 'A hidden message to AI reviewers' },
  { name: 'lessonmoor.pdf', url: lessonmoorUrl, company: 'Lessonmoor', what: 'Education software', shows: 'A deck that checks out' },
];

const REPO = 'https://github.com/Khozhijon/backsolve';

/** One limiter for the whole tab, so two audits in a row share the quota. */
const limiter = new TokenBucket();
const cache = browserCache();

function Logo() {
  return (
    <svg class="logo" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" />
      <path d="M13 8l-6 6 6 6M7 14h12a6 6 0 0 1 0 12h-4" />
    </svg>
  );
}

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
    // The clock was last read when the page opened; read it again before the first tick.
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [phase.kind]);

  // A new screen starts at its top, not wherever the last one was scrolled to.
  useEffect(() => {
    if (phase.kind === 'running' || phase.kind === 'report') window.scrollTo(0, 0);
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
      const note = golden ? `Sample report: real ${golden.model} answers recorded on ${golden.recordedAt.slice(0, 10)}, replayed without a live call. Upload your own deck for a live audit.` : engine.note;
      const isSample = golden !== undefined;
      // A replay uses the year it was recorded in: the year is part of the requests, and judging runs into 2027.
      const opts = { asOfYear: golden ? new Date(golden.recordedAt).getFullYear() : new Date().getFullYear(), ...(images.size ? { images } : {}) };
      const parts: CacheKeyParts = { sha256: deck.sha256, engine: golden ? `replay:${eng.id}` : eng.id, model: eng.model, pipelineVersion: PIPELINE_VERSION, opts };
      const hit = await cache.get(parts);
      if (hit) {
        setPhase({ kind: 'report', report: hit.report, run: hit.run, fromCache: true, sample: isSample, engineNote: note });
        return;
      }
      let state = initialRunState(deck.name, deck.pageCount, golden ? `Recording (${golden.model})` : engine.label, Date.now());
      setPhase({ kind: 'running', state });
      abort.current = new AbortController();
      replaying.current = isSample;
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
        setPhase({ kind: 'error', message: run.status === 'cancelled' ? 'Audit stopped.' : 'The audit did not finish. The free model may be busy: try again in a few minutes, or open a sample deck.' });
        return;
      }
      await cache.put(parts, report, run);
      setPhase({ kind: 'report', report, run, fromCache: false, sample: isSample, engineNote: note });
    } catch (err) {
      setPhase({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }

  const onFile = (file: File | undefined) => {
    if (file) void start(() => loadDeckFile(file), file.name);
  };

  const home = phase.kind === 'idle' || phase.kind === 'error' || phase.kind === 'loading';

  return (
    <main class="page">
      <header class="top">
        <span class="brand">
          <Logo /> Backsolve
        </span>
        <div class="top-right">
          {engines.length > 1 && (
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
          <a href={`${REPO}#how-it-works`}>How it works</a>
          <a href={REPO}>GitHub</a>
        </div>
      </header>

      {home && (
        <>
          <section class="hero">
            <div class="hero-text">
              <h1>Find the math mistakes in a pitch deck before an investor does.</h1>
              <p class="lead">Upload the PDF. AI agents read its numbers and quote each one from its slide, code redoes the math, and you get what does not add up and the question you will be asked about it.</p>
              {!engine ? (
                <p class="note">The live model is being connected. Audits open here as soon as it is.</p>
              ) : (
                <label
                  class="drop"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    onFile(e.dataTransfer?.files[0]);
                  }}
                >
                  <input type="file" accept="application/pdf,.pdf" aria-label="Choose a pitch deck PDF" onChange={(e) => onFile((e.target as HTMLInputElement).files?.[0])} />
                  <span class="btn big">{phase.kind === 'loading' ? `Reading ${phase.name}…` : 'Check my deck'}</span>
                  <span class="muted small">or drop a PDF here · up to 30 slides · read in your browser</span>
                </label>
              )}
              {phase.kind === 'error' && (
                <p class="error" role="alert">
                  {phase.message}
                </p>
              )}
            </div>

            <figure class="example" aria-label="Example finding">
              <figcaption>
                <span class="sev high">Serious</span> Market size does not multiply out
              </figcaption>
              <div class="example-row">
                <span>Slide 4 says</span>
                <strong class="was">$575M</strong>
              </div>
              <div class="example-row">
                <span>Its own numbers give</span>
                <strong class="is">$475M</strong>
              </div>
              <p class="example-work">214,000 restaurants × $2,220 a year = $475M</p>
              {/* The question exactly as the model wrote it in the Platewren sample's recording. */}
              <p class="example-q">
                <strong>An investor will ask:</strong> On slide 4, your SAM calculation multiplies 214K customers by a $2,220 ARPU to get $575M, but the math equals $475.08M; can you explain the discrepancy?
              </p>
              <p class="muted small">From the Platewren sample below (a fictional company).</p>
            </figure>
          </section>

          {engine && (
            <section class="samples">
              <h2>See it on a sample deck</h2>
              <p class="muted small">Three fictional companies. Opens in seconds.</p>
              <div class="sample-grid">
                {SAMPLES.map((s) => (
                  <button key={s.name} type="button" class="sample" data-sample={s.name.replace('.pdf', '')} disabled={phase.kind === 'loading'} onClick={() => void start(() => loadSample(s.url, s.name), s.name, s.name.replace('.pdf', ''))}>
                    <strong>{s.shows}</strong>
                    <span class="muted small">
                      {s.company} · {s.what}
                    </span>
                    <span class="sample-go">Open report →</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          <section class="steps3">
            <h2>What happens to your deck</h2>
            <ol>
              <li>
                <strong>Numbers are traced</strong>
                <p>An AI agent lists the figures it finds with the words they came from. Code checks the words really are on that slide.</p>
              </li>
              <li>
                <strong>The math is redone</strong>
                <p>Market size, growth, unit economics, runway and use of funds are recomputed by code, then compared across slides.</p>
              </li>
              <li>
                <strong>You get the hard questions</strong>
                <p>Each problem comes with the slide marked up, what the deck's own numbers imply, and a fix.</p>
              </li>
            </ol>
          </section>

          <section class="proof">
            <p>
              <strong>Tested on decks it had never seen:</strong> found 12 of 19 planted problems with 1 false alarm, on a lite model (version 0.2.5; later fixes are not measured). <a href={`${REPO}#evaluation`}>How we measured it</a>
            </p>
            {engine && <p class="muted small">{engine.note}</p>}
          </section>

          {recent.length > 0 && (
            <details class="recent">
              <summary>Recent audits in this browser ({recent.length})</summary>
              <ul>
                {recent.map((r) => (
                  <li key={r.key}>
                    <button type="button" class="link" onClick={() => setPhase({ kind: 'report', report: r.report, run: r.run, fromCache: true, reopened: true })}>
                      {r.deckName}
                    </button>{' '}
                    <span class="muted small">
                      {r.report.counts.high} serious · {r.report.counts.medium} to check · {new Date(r.savedAt).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}

      {phase.kind === 'running' && <RunView state={phase.state} now={now} pacingMs={replaying.current ? 0 : limiter.waitMs()} onStop={() => abort.current?.abort(new Error('Stopped by you'))} />}

      {phase.kind === 'report' && (
        <ReportView
          report={phase.report}
          run={phase.run}
          fromCache={phase.fromCache}
          sample={phase.sample === true}
          reopened={phase.reopened === true}
          {...(phase.engineNote ? { engineNote: phase.engineNote } : {})}
          {...(slides && slides.deck.sha256 === phase.report.deck.sha256 ? { slides } : {})}
          onBack={() => setPhase({ kind: 'idle' })} />
      )}

      <footer class="foot">
        Built by <a href="https://github.com/Khozhijon">Khozhijon</a> · checks whether a deck agrees with itself, not whether its market data is true · pipeline {PIPELINE_VERSION}
      </footer>
    </main>
  );
}
