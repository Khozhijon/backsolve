import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { RehearsalTurn } from '../agents/investor';
import { partlyRead } from '../cache/report-cache';
import type { PageText } from '../ingest/types';
import { browserNotebook, type Note } from '../memory/notebook';
import { compareVersions, fingerprint, problemKeys, type Earlier } from '../memory/versions';
import type { RunResult } from '../orchestrator/runner';
import type { Report } from '../pipeline/pipeline';
import type { Finding } from '../schema/finding';
import { fmtImplied, fmtMs, fmtNeeded, fmtPages, plural } from './format';
import { Rehearsal, type RehearsalSetup } from './Rehearsal';
import { FindingSlides, type Slides } from './SlideThumbs';
import { verdictWords } from '../agents/display';
import { originText, questionList, reportMarkdown, SEVERITY_WORD, verdictOf, type Audience } from './summary';
import { TraceView } from './TraceView';

function download(name: string, text: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** Cards where the second figure is what the claim would require, not what the deck's numbers produce. */
const NEEDED = /^implied_(?:rate|annual_spend|churn_monthly|churn_annual|monthly_burn|conversion|cagr)$/;

/** Tiles that the "what would have to be true" block says in full. */
const SOLVED = /^implied_(?:annual_spend|churn_monthly|churn_annual|monthly_burn|conversion)$/;

/** For each stated figure the slides' own numbers do not support: what one input would have to be. One line each. */
function WouldNeed({ needed }: { needed: NonNullable<Finding['needed']> }) {
  return (
    <div class="needed">
      <h4>What would have to be true, with the other figures as stated</h4>
      {needed.map((n) => (
        <p key={n.claim}>
          For <strong>{n.claim}</strong>:{' '}
          {n.options.map((o, i) => (
            <span key={i}>
              {i > 0 && ' or '}
              {o.lead}
              <strong class="need-figure">{fmtNeeded(o, o.value)}</strong>
              {o.tail} <span class="muted small">(deck says {fmtNeeded(o, o.stated)})</span>
            </span>
          ))}
        </p>
      ))}
    </div>
  );
}

/** What the deck states next to what its own numbers give, or what its claim would need. */
function Compare({ implied }: { implied: Finding['implied'] }) {
  return (
    <div class="compare">
      {implied.map((i) => (
        <div key={i.key} class="cmp">
          <p class="cmp-label">{i.label}</p>
          <dl>
            {i.deckValue !== undefined && (
              <div>
                <dt>Deck says</dt>
                <dd>{fmtImplied(i, i.deckValue)}</dd>
              </div>
            )}
            <div class="own">
              <dt>{NEEDED.test(i.key) ? 'Claim needs' : 'Its own math'}</dt>
              <dd>{fmtImplied(i, i.value)}</dd>
            </div>
          </dl>
        </div>
      ))}
    </div>
  );
}

const notebook = browserNotebook();

/** Why code turned down something the Auditor submitted. */
const TURNED_DOWN: Record<string, string> = {
  invalid: 'it did not match the schema',
  unknown_claim: 'it cited a figure that is not on the slides',
  unknown_tool_call: 'it cited a calculation that was never run',
  tool_says_consistent: 'the calculator says the numbers agree',
  tool_unverifiable: 'the calculator could not check it',
  no_tool: 'it is arithmetic, and no calculator was used',
  no_series: 'the deck has no series of the same measure for the years the rate states',
  not_comparable: 'the two figures may not be of the same thing or period',
  duplicate: 'already found',
};

export function ReportView({
  report: full,
  run,
  engineNote,
  sample = false,
  fromCache,
  reopened = false,
  slides,
  pages,
  rehearsal,
  previous,
  onBack,
  onNextDraft,
  onAgain,
}: {
  report: Report;
  run: RunResult;
  engineNote?: string;
  sample?: boolean;
  fromCache: boolean;
  reopened?: boolean;
  slides?: Slides;
  /** Slide text, needed to check a rehearsal answer; absent on a report reopened without its PDF. */
  pages?: PageText[];
  rehearsal?: RehearsalSetup;
  /** The last audit of an earlier version of this deck. */
  previous?: Earlier;
  onBack: () => void;
  /** Present on a sample that has a later draft bundled with it. */
  onNextDraft?: () => void;
  /** Audit the same deck again, without the stored report. */
  onAgain?: () => void;
}) {
  const scope = `${full.deck.sha256}${sample ? ':sample' : ''}`;
  const [version, setVersion] = useState(0);
  const keys = useMemo(() => problemKeys(full.findings), [full]);
  const keyOf = (f: Finding) => keys.get(f.id) ?? fingerprint(f);
  /** What the founder said about each problem: on this file, and on the version before it. */
  const notes = useMemo(() => {
    const out = new Map<string, { now: Note; before: Note }>();
    for (const f of full.findings) {
      const key = keyOf(f);
      out.set(key, { now: notebook.read(scope, key), before: previous ? notebook.read(`${previous.report.deck.sha256}${previous.sample ? ':sample' : ''}`, key) : {} });
    }
    return out;
  }, [full, previous, version]);
  const noteOf = (f: Finding) => notes.get(keyOf(f)) ?? { now: {}, before: {} };
  const save = (f: Finding, note: Note) => {
    notebook.write(scope, keyOf(f), note);
    setVersion((v) => v + 1);
  };
  // An empty string on this version means "put back", and it outranks what was said on the last one.
  const reasonOf = (f: Finding) => noteOf(f).now.setAside ?? noteOf(f).before.setAside;

  const aside = full.findings.filter((f) => reasonOf(f));
  const report = useMemo(() => {
    if (aside.length === 0) return full;
    const findings = full.findings.filter((f) => !aside.includes(f));
    const counts = { high: 0, medium: 0, low: 0 };
    for (const f of findings) counts[f.severity]++;
    return { ...full, findings, counts, questions: full.questions.filter((q) => q.findingIds.some((id) => findings.some((f) => f.id === id))), clean: false };
  }, [full, notes]);
  const diff = previous ? compareVersions(previous.report, full, pages) : undefined;

  const [audience, setAudience] = useState<Audience>('investor');
  const [selected, setSelected] = useState<string | undefined>(undefined);
  /** Counts card switches, so that each one can bring its heading into view once it is drawn. */
  const [switched, setSwitched] = useState({ count: 0, focus: false });
  const [copied, setCopied] = useState<string | undefined>(undefined);
  const detail = useRef<HTMLElement>(null);
  const list = useRef<HTMLOListElement>(null);

  const verdict =
    aside.length > 0 && report.findings.length === 0
      ? { tone: 'unknown' as const, title: 'Nothing left after what you set aside', detail: 'Your reasons are listed below. Code still stands by what it found.' }
      : verdictOf(report);
  const answered = report.findings.filter((f) => noteOf(f).now.turns?.length).length;
  const [reason, setReason] = useState<string | undefined>(undefined);
  const found = report.findings.findIndex((f) => f.id === selected);
  // With nothing picked yet, a sample opens on the first problem that has an answer ready to click.
  const ready = sample && rehearsal ? report.findings.findIndex((f) => rehearsal.suggestions(keyOf(f), []).length > 0) : -1;
  const index = found >= 0 ? found : Math.max(ready, 0);
  const current = report.findings[index];
  const tiles = current?.implied.filter((i) => !(current.needed && SOLVED.test(i.key))) ?? [];
  // What the box below says in full is not said twice.
  // Hidden words are printed large beside the slide, so the sentence does not quote them again.
  const explanation = current?.needed
    ? current.explanation.replace(/\s+The claim needs .*$/, '')
    : current?.category === 'hidden_text' && slides
      ? current.explanation.replace(/: "[\s\S]+"$/, '.')
      : current?.explanation;
  const base = report.deck.name.replace(/\.pdf$/i, '');

  const show = (id: string, focus: boolean) => {
    setSelected(id);
    setReason(undefined);
    setSwitched((s) => ({ count: s.count + 1, focus }));
  };
  const pick = (id: string) => show(id, false);
  // Previous and Next sit inside the card they replace, so the focus has to be put somewhere: on the new heading.
  const move = (by: number) => {
    const next = report.findings[index + by];
    if (next) show(next.id, true);
  };
  // On a narrow screen the list is one row: keep the open problem in sight in it.
  useEffect(() => {
    const row = list.current;
    const item = row?.querySelector<HTMLElement>('[aria-current="true"]');
    if (row && item) row.scrollLeft += item.getBoundingClientRect().left - row.getBoundingClientRect().left - 4;
  }, [current?.id]);
  useEffect(() => {
    const card = detail.current;
    if (!switched.count || !card) return;
    const heading = card.querySelector('h3');
    if (switched.focus && heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    const { top } = card.getBoundingClientRect();
    // Under the list on a narrow screen, or scrolled past on a wide one: bring the heading to the top.
    if (top < 0 || top > window.innerHeight * 0.4) card.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  }, [switched]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(questionList(report, audience));
      setCopied('Copied');
    } catch {
      setCopied('Copy failed');
    }
    setTimeout(() => setCopied(undefined), 2000);
  };

  return (
    <section class="report">
      <div class="report-bar">
        <button type="button" class="link" onClick={onBack}>
          ← New audit
        </button>
        <div class="actions">
          <div class="toggle" role="group" aria-label="View for">
            <button type="button" aria-pressed={audience === 'investor'} onClick={() => setAudience('investor')}>
              Investor view
            </button>
            <button type="button" aria-pressed={audience === 'founder'} onClick={() => setAudience('founder')}>
              Founder view
            </button>
          </div>
          {report.questions.length > 0 && (
            <button type="button" class="btn ghost" onClick={() => void copy()}>
              {copied ?? (audience === 'investor' ? 'Copy questions' : 'Copy fix list')}
            </button>
          )}
          <button type="button" class="btn" onClick={() => download(`${base}.backsolve.md`, reportMarkdown(report, audience, aside.map((f) => ({ title: f.title, reason: reasonOf(f)! })), report.findings.flatMap((f) => (noteOf(f).now.turns ?? []).map((t) => ({ title: f.title, verdict: verdictWords(t, f), turn: t })))), 'text/markdown')}>
            Download report
          </button>
        </div>
      </div>

      <div class={`verdict ${verdict.tone}`}>
        <div>
          <p class="verdict-deck">
            {report.deck.name} · {report.deck.pages} slides
          </p>
          <h1 class="verdict-title">{verdict.title}</h1>
          <p class="verdict-detail">{verdict.detail}</p>
          <p class="muted small">An automated check: it can miss errors and raise false ones. Not financial or investment advice.</p>
        </div>
        <ul class="stats">
          <li class="s-high">
            <strong>{report.counts.high}</strong> serious
          </li>
          <li class="s-medium">
            <strong>{report.counts.medium}</strong> to check
          </li>
          <li class="s-low">
            <strong>{report.counts.low}</strong> minor
          </li>
          <li class="s-ok">
            <strong>{report.passed.length}</strong> passed
          </li>
        </ul>
      </div>

      {(sample || fromCache || onNextDraft || partlyRead(full)) && (
        <div class="report-meta">
          {sample ? (
            <span class="pill">Sample: recorded model answers, replayed with no live call.</span>
          ) : (
            <>
              {fromCache && <span class="pill">Saved report from this browser: no new model calls.</span>}
              {onAgain && (fromCache || partlyRead(full)) && (
                <button type="button" class="btn ghost" onClick={onAgain}>
                  Audit again
                </button>
              )}
            </>
          )}
          {onNextDraft && (
            <span class="next-draft">
              The founder sent a second draft.{' '}
              <button type="button" class="link" onClick={onNextDraft}>
                Open draft 2 and see what changed →
              </button>
            </span>
          )}
        </div>
      )}

      {previous && diff && (
        <details class="versions" open>
          <summary>
            Since your last version ({previous.sample ? 'draft 1' : new Date(previous.savedAt).toLocaleDateString()}): <strong class="ok">{diff.fixed.length} fixed</strong> · <strong>{diff.still.length} still there</strong> · <strong class={diff.added.length ? 'bad' : ''}>{diff.added.length} new</strong>
            {diff.notFound.length > 0 && <> · <strong>{diff.notFound.length} not found again</strong></>}
            {diff.unchecked.length > 0 && <> · <strong>{diff.unchecked.length} not re-checked</strong></>}
          </summary>
          <ul>
            {diff.fixed.map((f) => (
              <li key={`x${f.id}`}>Fixed: {f.title}</li>
            ))}
            {diff.notFound.map((f) => (
              <li key={`m${f.id}`}>Not found again: {f.title} (its words or figures are still on the slides, so it is not counted as fixed)</li>
            ))}
            {diff.unchecked.map((f) => (
              <li key={`u${f.id}`}>Not re-checked: {f.title} ({pages ? 'this run did not finish' : 'the slides are not loaded'})</li>
            ))}
            {diff.still.map((f) => (
              <li key={`s${f.id}`}>Still there: {f.title}</li>
            ))}
            {diff.added.map((f) => (
              <li key={`n${f.id}`}>New: {f.title}</li>
            ))}
          </ul>
        </details>
      )}
      {reopened && !slides && <p class="note small">Saved audits keep the report, not your PDF, so slide images are not shown here. Load the deck again to see them; the cached report is reused with no new calls.</p>}

      {report.notChecked.length > 0 && (
        <div class="notchecked">
          <h3>Not checked</h3>
          <ul>
            {report.notChecked.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      )}

      {current && (
        <div class="split">
          <nav class="flist" aria-label="Problems found">
            <ol ref={list}>
              {report.findings.map((f) => (
                <li key={f.id}>
                  <button type="button" class={`fitem ${f.severity}`} aria-current={f.id === current.id} onClick={() => pick(f.id)}>
                    <span class="fitem-meta">
                      <span class={`sev ${f.severity}`}>{SEVERITY_WORD[f.severity]}</span>
                      <span class="muted small">{fmtPages(f.pages)}</span>
                    </span>
                    <span class="fitem-title">{f.title}</span>
                    {noteOf(f).now.turns?.length ? <span class={`rehearsed ${noteOf(f).now.turns!.at(-1)!.outcome}`}>Rehearsed</span> : null}
                  </button>
                </li>
              ))}
            </ol>
            {rehearsal && pages && (
              <p class="muted small progress">
                {answered} of {report.findings.length} rehearsed
              </p>
            )}
          </nav>

          <article class={`detail ${current.severity}`} key={current.id} ref={detail}>
            <p class="detail-count muted small">
              Problem {index + 1} of {report.findings.length} · {fmtPages(current.pages)}
            </p>
            <h3>{current.title}</h3>
            {/* With "deck says / own math" tiles the slide speaks for itself, and the sentence moves under "Show the working". */}
            {tiles.length === 0 && <p class="explain">{explanation}</p>}

            {slides ? (
              <FindingSlides finding={current} claims={report.claims} slides={slides}>
                {tiles.length > 0 && <Compare implied={tiles} />}
              </FindingSlides>
            ) : (
              <>
                {pages && <div class="slide-wait">Drawing the slide…</div>}
                {tiles.length > 0 && <Compare implied={tiles} />}
              </>
            )}

            {current.needed && <WouldNeed needed={current.needed} />}

            {report.questions
              .filter((q) => q.findingIds.includes(current.id))
              .map((q) => (
                <div key={q.id} class="q">
                  <span class="q-label">{audience === 'investor' ? 'An investor will ask' : 'How to fix it'}</span>
                  <p>{audience === 'investor' ? q.question : q.fix}</p>
                </div>
              ))}

            {rehearsal && pages && (
              <Rehearsal
                key={keyOf(current)}
                finding={current}
                problem={keyOf(current)}
                question={report.questions.find((q) => q.findingIds.includes(current.id))?.question ?? `How do you explain this: ${current.explanation}`}
                claims={report.claims}
                pages={pages}
                turns={noteOf(current).now.turns ?? []}
                earlier={(noteOf(current).before.turns ?? []).map((t: RehearsalTurn) => t.answer)}
                setup={rehearsal}
                onTurns={(turns) => save(current, { ...noteOf(current).now, turns })}
              />
            )}

            {(current.working.length > 0 || tiles.length > 0) && (
              <details class="working">
                <summary>Show the working</summary>
                {tiles.length > 0 && <p>{current.explanation}</p>}
                {current.working.length > 0 && <pre>{current.working.join('\n')}</pre>}
              </details>
            )}
            <p class="muted small origin">{originText(current)}</p>
            {reason === undefined ? (
              <button type="button" class="link small" onClick={() => setReason('')}>
                Not a mistake? Say why
              </button>
            ) : (
              <form
                class="aside-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!reason.trim()) return;
                  save(current, { ...noteOf(current).now, setAside: reason.trim() });
                  setReason(undefined);
                  setSelected(undefined);
                }}
              >
                <input aria-label="Why it is not a mistake" maxLength={200} placeholder="For example: the two figures are from different months" value={reason} onInput={(e) => setReason((e.target as HTMLInputElement).value)} />
                <button type="submit" class="btn ghost" disabled={!reason.trim()}>
                  Set aside
                </button>
                <button type="button" class="link small" onClick={() => setReason(undefined)}>
                  Cancel
                </button>
              </form>
            )}

            <div class="detail-nav">
              <button type="button" class="btn ghost" disabled={index === 0} onClick={() => move(-1)}>
                ← Previous
              </button>
              <button type="button" class="btn ghost" disabled={index >= report.findings.length - 1} onClick={() => move(1)}>
                Next problem →
              </button>
            </div>
          </article>
        </div>
      )}

      {aside.length > 0 && (
        <section class="yours">
          <h3>Set aside by you</h3>
          <ul>
            {aside.map((f) => (
              <li key={f.id}>
                <strong>{f.title}</strong> ({fmtPages(f.pages)}): “{reasonOf(f)}” <span class="muted small">{noteOf(f).now.setAside ? '' : 'from your last version '}</span>
                <button type="button" class="link small" onClick={() => save(f, { ...noteOf(f).now, setAside: '' })}>
                  Put back
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section class="how-checked">
        <h3>How this was checked</h3>
        <p class="muted small">
          {report.coverage.read} of {report.coverage.total} numbers read · {plural(report.rejected.length, 'quote')} rejected · {report.model} · pipeline {report.pipelineVersion} ·{' '}
          {sample ? `${plural(run.totals.calls, 'recorded model call')}, replayed with no new calls` : `${plural(run.totals.calls, 'model call')} · ${fmtMs(run.totals.ms)}`}
          {fromCache && !sample ? ' · from this browser’s cache (no new calls)' : ''}
        </p>
        {engineNote && <p class="muted small">{engineNote}</p>}

        {report.passed.length > 0 && (
          <details class="passed">
            <summary>{plural(report.passed.length, 'check')} passed</summary>
            <ul>
              {report.passed.map((p, i) => (
                <li key={i}>
                  {p.result.tool}: {p.result.explanation} <span class="muted small">{fmtPages(p.pages)}</span>
                </li>
              ))}
            </ul>
          </details>
        )}

        {report.rejected.length > 0 && (
          <details class="rejected">
            <summary>{plural(report.rejected.length, 'model quote')} rejected (the slide does not show it that way)</summary>
            <ul>
              {report.rejected.map((c) => (
                <li key={c.id}>
                  “{c.quote}” <span class="muted small">p.{c.page} · {c.verification.reason === 'value_not_in_quote' ? 'the model’s number is not in these words' : 'these words are not on the slide'}</span>
                </li>
              ))}
            </ul>
          </details>
        )}

        {(report.setAside?.length ?? 0) > 0 && (
          <details class="set-aside" open>
            <summary>{plural(report.setAside!.length, 'finding')} argued down by the Skeptic</summary>
            <ul>
              {report.setAside!.map((x) => (
                <li key={x.finding.id}>
                  <strong>{x.finding.title}</strong> ({fmtPages(x.finding.pages)}). {x.reason} <span class="muted small">The slide says: “{x.quote}”</span>
                </li>
              ))}
            </ul>
          </details>
        )}

        {report.agentLog && (
          <details class="agent-log">
            <summary>
              What the Auditor did: {plural(report.agentLog.toolCalls.length, 'calculator call')} · {plural(report.agentLog.turnedDown.length, 'claim')} turned down by code
            </summary>
            <ul>
              {report.agentLog.toolCalls.map((c) => (
                <li key={c.id}>
                  <code>
                    {c.name}({Object.entries(c.args).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')})
                  </code>{' '}
                  → <strong>{c.verdict}</strong> <span class="muted small">{c.explanation}</span>
                </li>
              ))}
              {report.agentLog.turnedDown.map((d, i) => (
                <li key={`d${i}`}>
                  Turned down: “{d.title}” <span class="muted small">{TURNED_DOWN[d.reason] ?? d.reason}</span>
                </li>
              ))}
            </ul>
          </details>
        )}

        <TraceView run={run} replayed={sample} />
        <button type="button" class="link small" onClick={() => download(`${base}.backsolve.json`, JSON.stringify({ report: full, trace: run, notes: Object.fromEntries([...notes].map(([k, v]) => [k, v.now])) }, null, 2), 'application/json')}>
          Export JSON
        </button>
      </section>
    </section>
  );
}
