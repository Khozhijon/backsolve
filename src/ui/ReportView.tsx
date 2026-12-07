import { useRef, useState } from 'preact/hooks';
import type { RunResult } from '../orchestrator/runner';
import type { Report } from '../pipeline/pipeline';
import type { Finding } from '../schema/finding';
import { fmtImplied, fmtMs, fmtPages, plural } from './format';
import { FindingSlides, type Slides } from './SlideThumbs';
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

/** Why code turned down something the Auditor submitted. */
const TURNED_DOWN: Record<string, string> = {
  invalid: 'it did not match the schema',
  unknown_claim: 'it cited a figure that is not on the slides',
  unknown_tool_call: 'it cited a calculation that was never run',
  tool_says_consistent: 'the calculator says the numbers agree',
  tool_unverifiable: 'the calculator could not check it',
  no_tool: 'it is arithmetic, and no calculator was used',
  duplicate: 'already found',
};

export function ReportView({ report, run, engineNote, sample = false, fromCache, reopened = false, slides, onBack }: { report: Report; run: RunResult; engineNote?: string; sample?: boolean; fromCache: boolean; reopened?: boolean; slides?: Slides; onBack: () => void }) {
  const [audience, setAudience] = useState<Audience>('investor');
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [copied, setCopied] = useState<string | undefined>(undefined);
  const detail = useRef<HTMLElement>(null);

  const verdict = verdictOf(report);
  const found = report.findings.findIndex((f) => f.id === selected);
  const index = found < 0 ? 0 : found;
  const current = report.findings[index];
  const base = report.deck.name.replace(/\.pdf$/i, '');

  const pick = (id: string) => {
    setSelected(id);
    // On a narrow screen the detail sits under the list, so bring it into view.
    if (window.matchMedia('(max-width: 820px)').matches) detail.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const move = (by: number) => {
    const next = report.findings[index + by];
    if (next) setSelected(next.id);
  };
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
          <button type="button" class="btn" onClick={() => download(`${base}.backsolve.md`, reportMarkdown(report, audience), 'text/markdown')}>
            Download report
          </button>
        </div>
      </div>

      <div class={`verdict ${verdict.tone}`}>
        <div>
          <p class="verdict-deck">
            {report.deck.name} · {report.deck.pages} slides
          </p>
          <h2>{verdict.title}</h2>
          <p class="verdict-detail">{verdict.detail}</p>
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

      {sample && engineNote && <p class="pill">{engineNote}</p>}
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
            <ol>
              {report.findings.map((f) => (
                <li key={f.id}>
                  <button type="button" class={`fitem ${f.severity}`} aria-current={f.id === current.id} onClick={() => pick(f.id)}>
                    <span class="fitem-meta">
                      <span class={`sev ${f.severity}`}>{SEVERITY_WORD[f.severity]}</span>
                      <span class="muted small">{fmtPages(f.pages)}</span>
                    </span>
                    <span class="fitem-title">{f.title}</span>
                  </button>
                </li>
              ))}
            </ol>
          </nav>

          <article class={`detail ${current.severity}`} key={current.id} ref={detail}>
            <p class="detail-count muted small">
              Problem {index + 1} of {report.findings.length} · {fmtPages(current.pages)}
            </p>
            <h3>{current.title}</h3>
            <p class="explain">{current.explanation}</p>

            {slides ? (
              <FindingSlides finding={current} claims={report.claims} slides={slides}>
                {current.implied.length > 0 && <Compare implied={current.implied} />}
              </FindingSlides>
            ) : (
              current.implied.length > 0 && <Compare implied={current.implied} />
            )}

            {report.questions
              .filter((q) => q.findingIds.includes(current.id))
              .map((q) => (
                <div key={q.id} class="q">
                  <span class="q-label">{audience === 'investor' ? 'An investor will ask' : 'How to fix it'}</span>
                  <p>{audience === 'investor' ? q.question : q.fix}</p>
                </div>
              ))}

            {current.working.length > 0 && (
              <details class="working">
                <summary>Show the working</summary>
                <pre>{current.working.join('\n')}</pre>
              </details>
            )}
            <p class="muted small origin">{originText(current)}</p>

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

      <section class="how-checked">
        <h3>How this was checked</h3>
        <p class="muted small">
          {report.coverage.read} of {report.coverage.total} numbers read · {plural(report.rejected.length, 'quote')} rejected · {report.model} · pipeline {report.pipelineVersion} ·{' '}
          {sample ? `${plural(run.totals.calls, 'recorded model call')}, replayed with no new calls` : `${plural(run.totals.calls, 'model call')} · ${fmtMs(run.totals.ms)}`}
          {fromCache && !sample ? ' · from this browser’s cache (no new calls)' : ''}
        </p>
        {!sample && engineNote && <p class="muted small">{engineNote}</p>}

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
        <button type="button" class="link small" onClick={() => download(`${base}.backsolve.json`, JSON.stringify({ report, trace: run }, null, 2), 'application/json')}>
          Export JSON
        </button>
      </section>
    </section>
  );
}
