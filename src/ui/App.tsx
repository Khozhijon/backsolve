import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import lessonmoorUrl from '../../fixtures/decks/lessonmoor/deck.pdf?url';
import platewrenUrl from '../../fixtures/decks/platewren/deck.pdf?url';
import siltbeaconUrl from '../../fixtures/decks/siltbeacon/deck.pdf?url';
import platewrenDraft2Url from '../../fixtures/versions/platewren-v2/deck.pdf?url';
import { noLiveEngine, RecordingEngine } from '../engine/recording';
import { browserCache, type CachedAudit, type CacheKeyParts } from '../cache/report-cache';
import { TokenBucket } from '../orchestrator/rate-limit';
import type { Engine } from '../engine/types';
import type { Deck, PageText } from '../ingest/types';
import { previousVersion, type Earlier } from '../memory/versions';
import type { RunResult } from '../orchestrator/runner';
import { auditDeck, type Report } from '../pipeline/pipeline';
import { PIPELINE_VERSION } from '../version';
import { engineChoices, type EngineChoice } from './engines';
import { loadGolden } from './golden';
import { loadDeckFile, loadSample, type LoadedDeck, type Thumbs } from './load-deck';
import type { RehearsalSetup } from './Rehearsal';
import { ReportView } from './ReportView';
import { loadRehearsal, SAMPLE_ANSWERS } from './sample-rehearsal';
import { initialRunState, reduceRun, RunView, type RunState } from './RunView';
import type { Slides } from './SlideThumbs';

type Phase =
  | { kind: 'idle' }
  | { kind: 'loading'; name: string }
  | { kind: 'running'; state: RunState }
  | { kind: 'report'; report: Report; run: RunResult; fromCache: boolean; sample?: boolean; engineNote?: string; reopened?: boolean; previous?: Earlier }
  | { kind: 'error'; message: string };

/** Our own fictional dev decks, bundled as samples. */
const SAMPLES = [
  { name: 'platewren.pdf', url: platewrenUrl, company: 'Platewren', what: 'Restaurant fintech, seed round', shows: 'Numbers that do not multiply out' },
  { name: 'siltbeacon.pdf', url: siltbeaconUrl, company: 'Siltbeacon', what: 'Farm technology', shows: 'A hidden message to AI reviewers' },
  { name: 'lessonmoor.pdf', url: lessonmoorUrl, company: 'Lessonmoor', what: 'Education software', shows: 'A deck that checks out' },
];

const REPO = 'https://github.com/Khozhijon/backsolve';
const PRIVACY = `${import.meta.env.BASE_URL}privacy.html`;
const LICENCES = `${import.meta.env.BASE_URL}third-party-licences.txt`;

/** One limiter for the whole tab, so two audits in a row share the quota. */
const limiter = new TokenBucket();
const cache = browserCache();

/** Dev server only: keeps each live answer for a sample, so it can be replayed in the built app. */
const recordSample = (run: string, slug: string) => (key: string, response: unknown) => void fetch(`/__eval/record?set=dev&run=${run}&slug=${slug}`, { method: 'POST', body: JSON.stringify({ key, response }) });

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
  /** Counts decks read, so a slow render of an earlier one is ignored. */
  const reading = useRef(0);
  /** Thumbnails of the deck read last; shown only on a report for the same file (same SHA-256). */
  const [slides, setSlides] = useState<Slides | undefined>();
  /** Slide text of the deck read last, with its file hash. */
  const [text, setText] = useState<{ sha256: string; pages: PageText[] } | undefined>();
  /** Slug of the sample on screen, and what its rehearsal has recorded. */
  const sampleSlug = useRef<string | undefined>(undefined);
  /** Loads the deck on screen once more, past the cache. */
  const reload = useRef<(() => void) | undefined>(undefined);
  /** A report reopened without its PDF that is to be audited afresh when the file is chosen again. */
  const [again, setAgain] = useState<{ sha256: string; name: string } | undefined>();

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

  // A new screen starts at its top, not wherever the last one was scrolled to, with the focus on its heading so that
  // a keyboard or screen reader starts there too. The page as first opened is left alone.
  const lastScreen = useRef<Phase['kind']>('idle');
  useEffect(() => {
    const from = lastScreen.current;
    lastScreen.current = phase.kind;
    const backHome = phase.kind === 'idle' && from === 'report';
    if (phase.kind !== 'running' && phase.kind !== 'report' && !backHome) return;
    window.scrollTo(0, 0);
    const heading = document.querySelector<HTMLElement>('.run h2, .report h1, .hero h1');
    heading?.setAttribute('tabindex', '-1');
    heading?.focus({ preventScroll: true });
  }, [phase.kind]);

  /** Ticked by the visitor before a deck of their own may be sent to the model. The samples need none of it. */
  const [agreed, setAgreed] = useState(false);
  /** The same tick, read at the moment a rehearsal answer would be sent. */
  const agreedRef = useRef(agreed);
  agreedRef.current = agreed;

  /**
   * `sample`: the id of a bundled sample deck; when a recording of real answers exists for it, it is replayed instead of calling the model.
   * `before`: the audit this deck is the next draft of, when the app knows it.
   * `fresh`: ask the model again even if this browser has a report for the file.
   */
  async function start(load: (onSlide: (deck: Deck, thumbs: Thumbs) => void) => Promise<LoadedDeck>, name: string, sample?: string, before?: Earlier, fresh = false) {
    if (!engine) return;
    setPhase({ kind: 'loading', name });
    try {
      setSlides(undefined);
      const mine = ++reading.current;
      const { deck, images } = await load((d, thumbs) => {
        // A slide from a deck that has since been replaced is not shown.
        if (mine === reading.current) setSlides({ deck: d, thumbs });
      });
      setText({ sha256: deck.sha256, pages: deck.pages });
      sampleSlug.current = sample;
      reload.current = () => void start(load, name, sample, before, true);
      const skipCache = fresh || again?.sha256 === deck.sha256;
      if (again?.sha256 === deck.sha256) setAgain(undefined);
      const golden = sample ? await loadGolden(sample) : undefined;
      let eng: Engine = golden ? new RecordingEngine(noLiveEngine('firebase', golden.model), golden.recording) : await engine.create();
      // On the dev server, a sample with no recording yet is audited live and its answers are kept for one.
      if (sample && !golden && import.meta.env.DEV && engine.id.startsWith('firebase')) eng = new RecordingEngine(eng, {}, recordSample(`sample-${PIPELINE_VERSION.replaceAll('.', '')}`, sample));
      const note = golden ? `The recording: real ${golden.model} answers from ${golden.recordedAt.slice(0, 10)}. Upload your own deck for a live audit.` : engine.note;
      const isSample = golden !== undefined;
      // A replay uses the year it was recorded in: the year is part of the requests, and judging runs into 2027.
      const opts = { asOfYear: golden ? new Date(golden.recordedAt).getFullYear() : new Date().getFullYear(), ...(images.size ? { images } : {}) };
      const parts: CacheKeyParts = { sha256: deck.sha256, engine: golden ? `replay:${eng.id}` : eng.id, model: eng.model, pipelineVersion: PIPELINE_VERSION, opts };
      // A sample replays in a moment, and always with the code that is deployed now.
      const hit = isSample || skipCache ? undefined : await cache.get(parts);
      if (hit) {
        setPhase({ kind: 'report', report: hit.report, run: hit.run, fromCache: true, sample: isSample, engineNote: note, ...(before ? { previous: before } : {}) });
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
      setPhase({ kind: 'report', report, run, fromCache: false, sample: isSample, engineNote: note, ...(before ? { previous: before } : {}) });
    } catch (err) {
      setPhase({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }

  const onFile = (file: File | undefined) => {
    if (file && agreed) void start((onSlide) => loadDeckFile(file, onSlide), file.name);
  };

  /** Who answers a rehearsal: the recording for a sample answer, the live model for anything else. */
  const rehearsalFor = (isSample: boolean): RehearsalSetup | undefined => {
    const chosen = engine;
    if (!chosen) return undefined;
    const slug = isSample ? sampleSlug.current : undefined;
    const answers = slug ? (SAMPLE_ANSWERS[slug] ?? []) : [];
    return {
      engine: async () => {
        let live: Promise<Engine> | undefined;
        // Only what has no recording reaches this: nothing leaves the browser for the model without the tick.
        const lazy: Engine = {
          id: 'firebase',
          model: chosen.id,
          generate: async (req, signal) => {
            if (chosen.id !== 'scripted' && !agreedRef.current) throw new Error('tick the box first: this answer would go to the live model');
            return (await (live ??= chosen.create())).generate(req, signal);
          },
        };
        const recorded = slug ? await loadRehearsal(slug) : undefined;
        if (!slug) return chosen.create();
        const keep = import.meta.env.DEV ? recordSample(`rehearsal-${PIPELINE_VERSION.replaceAll('.', '')}`, slug) : undefined;
        return new RecordingEngine(lazy, { ...(recorded?.recording ?? {}) }, keep);
      },
      limiter,
      // A second-turn answer is recorded after the first suggestion only, so it is offered only after that one.
      suggestions: (problem, said) => {
        const forProblem = answers.filter((a) => a.problem === problem);
        if (said.length > 0 && said[0] !== forProblem.find((a) => a.turn === 0)?.answer) return [];
        return forProblem.filter((a) => a.turn === said.length).map((a) => a.answer);
      },
      note: 'Your answer and these slides go to Google’s Gemini, which may keep and read them.',
      ...(slug ? { chipsNote: 'The suggested answers replay real model replies. Your own words go to Gemini, live.' } : {}),
      ...(chosen.id === 'scripted' ? {} : { consent: { agreed, set: setAgreed, privacy: PRIVACY } }),
    };
  };

  const previousOf = (report: Report): Earlier | undefined => previousVersion(report, recent);
  const rehearsal = phase.kind === 'report' ? rehearsalFor(phase.sample === true) : undefined;
  const previous = phase.kind !== 'report' ? undefined : (phase.previous ?? (phase.sample ? undefined : previousOf(phase.report)));
  const nextDraft =
    phase.kind === 'report' && phase.sample && phase.report.deck.name === 'platewren.pdf'
      ? () => void start((onSlide) => loadSample(platewrenDraft2Url, 'platewren-v2.pdf', onSlide), 'platewren-v2.pdf', 'platewren-v2', { report: phase.report, savedAt: Date.now(), sample: true })
      : undefined;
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
              <p class="lead">Upload the PDF. AI agents read its numbers, code redoes the math, and you get what does not add up. Then rehearse: answer the investor’s question and get pressed on it, with every figure checked against your slides.</p>
              {!engine ? (
                <p class="note">The live model is being connected. Audits open here as soon as it is.</p>
              ) : (
                <>
                  <label class="consent small">
                    <input type="checkbox" checked={agreed} onChange={(e) => setAgreed((e.target as HTMLInputElement).checked)} />
                    <span>
                      To check my own deck or type my own rehearsal answers: I am 18 or over and not in the EEA, Switzerland or the UK; I may share what I send and it holds no confidential or personal information; and I know it goes to Google’s Gemini, where human reviewers may read it. <a href={PRIVACY}>Privacy</a>
                    </span>
                  </label>
                  <label
                    class={agreed ? 'drop' : 'drop off'}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      onFile(e.dataTransfer?.files[0]);
                    }}
                  >
                    <input type="file" accept="application/pdf,.pdf" aria-label="Choose a pitch deck PDF" disabled={!agreed} onChange={(e) => onFile((e.target as HTMLInputElement).files?.[0])} />
                    <span class="btn big">{phase.kind === 'loading' ? `Reading ${phase.name}…` : 'Check my deck'}</span>
                    <span class="muted small">{agreed ? 'or drop a PDF here · up to 30 slides' : 'tick the box above first · the samples below need no tick'}</span>
                  </label>
                </>
              )}
              {again && (
                <p class="note" role="status">
                  Choose {again.name} again: it will be audited afresh, not taken from this browser’s cache.
                </p>
              )}
              <p class="muted small">The three sample decks below always work, with recorded model answers. A live audit of your own deck uses a shared free quota and may be refused when it runs out.</p>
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
              <p class="example-q">
                The slide counts 214,000 independent restaurants: a market, not customers. <strong>Then you rehearse</strong> the investor’s question about it.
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
                  <button key={s.name} type="button" class="sample" data-sample={s.name.replace('.pdf', '')} disabled={phase.kind === 'loading'} onClick={() => void start((onSlide) => loadSample(s.url, s.name, onSlide), s.name, s.name.replace('.pdf', ''))}>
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
                <strong>You rehearse the hard questions</strong>
                <p>Answer each one. An investor agent presses you, using your slides and the same calculators. Fix the deck, load it again, and see what is solved.</p>
              </li>
            </ol>
          </section>

          <section class="proof">
            <p>
              <strong>Tested on decks it had never seen:</strong> found 12 of 19 planted problems with 1 false alarm, on a lite model (version 0.2.5). <a href={`${REPO}#evaluation`}>How we measured it</a>
            </p>
            <p class="small">
              <strong>Two later runs went worse.</strong> On three new fictional decks one plain prompt found 9 of 19 by a reading of each finding, against 6 for us. On three real public decks we found no real error and raised 11 false alarms (fixed since, not re-measured).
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
          {...(text && text.sha256 === phase.report.deck.sha256 ? { pages: text.pages } : {})}
          {...(rehearsal ? { rehearsal } : {})}
          {...(previous ? { previous } : {})}
          {...(nextDraft ? { onNextDraft: nextDraft } : {})}
          onAgain={() => {
            if (!phase.reopened) return reload.current?.();
            setAgain({ sha256: phase.report.deck.sha256, name: phase.report.deck.name });
            setPhase({ kind: 'idle' });
          }}
          onBack={() => setPhase({ kind: 'idle' })} />
      )}

      <footer class="foot">
        Built by <a href="https://github.com/Khozhijon">Khozhijon</a> · checks whether a deck agrees with itself, not whether its market data is true · pipeline {PIPELINE_VERSION} · <a href={PRIVACY}>Privacy</a> · <a href={LICENCES}>Third-party licences</a>
      </footer>
    </main>
  );
}
