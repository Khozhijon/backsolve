import { useState } from 'preact/hooks';
import type { RunResult } from '../orchestrator/runner';
import type { Report } from '../pipeline/pipeline';
import type { Finding } from '../schema/finding';
import { fmtImplied, fmtMs, fmtPages, plural } from './format';
import { FindingSlides, type Slides } from './SlideThumbs';
import { TraceView } from './TraceView';

type Audience = 'investor' | 'founder';

export function ReportView({ report, run, engineNote, fromCache, reopened = false, slides, onBack }: { report: Report; run: RunResult; engineNote?: string; fromCache: boolean; reopened?: boolean; slides?: Slides; onBack: () => void }) {
  const [audience, setAudience] = useState<Audience>('investor');
  const questionsFor = (f: Finding) => report.questions.filter((q) => q.findingIds.includes(f.id));

  const exportJson = () => {
    const blob = new Blob([JSON.stringify({ report, trace: run }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${report.deck.name.replace(/\.pdf$/i, '')}.backsolve.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <section class="report">
      <div class="report-head">
        <div>
          <h2>{report.deck.name}</h2>
          <p class="muted small">
            {report.deck.pages} slides · {report.model} · pipeline {report.pipelineVersion} · {run.totals.calls} calls · {fmtMs(run.totals.ms)}
            {fromCache ? ' · from this browser’s cache (no new calls)' : ''}
          </p>
          {engineNote && <p class="note">{engineNote}</p>}
          {reopened && !slides && <p class="note small">Saved audits keep the report, not your PDF, so slide images are not shown here. Load the deck again to see them; the cached report is reused with no new calls.</p>}
        </div>
        <div class="actions">
          <div class="toggle" role="group" aria-label="View for">
            <button type="button" aria-pressed={audience === 'investor'} onClick={() => setAudience('investor')}>
              Investor
            </button>
            <button type="button" aria-pressed={audience === 'founder'} onClick={() => setAudience('founder')}>
              Founder
            </button>
          </div>
          <button type="button" class="btn ghost" onClick={exportJson}>
            Export JSON
          </button>
          <button type="button" class="btn ghost" onClick={onBack}>
            New audit
          </button>
        </div>
      </div>

      <div class="summary">
        <span class="sev high">{report.counts.high} high</span>
        <span class="sev medium">{report.counts.medium} medium</span>
        <span class="sev low">{report.counts.low} low</span>
        <span class="muted small">
          Read {report.coverage.read} of {report.coverage.total} numbers on the slides · {plural(report.passed.length, 'check')} passed · {plural(report.rejected.length, 'quote')} rejected
        </span>
      </div>

      {report.clean && (
        <div class="clean">
          <strong>No math problems found</strong> in the {report.coverage.read} of {report.coverage.total} numbers Backsolve read. Every check that could run passed. This is not a verdict on the business, only on the numbers as written.
        </div>
      )}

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

      <ol class="findings">
        {report.findings.map((f) => (
          <li key={f.id} class={`finding ${f.severity}`}>
            <div class="f-head">
              <span class={`sev ${f.severity}`}>{f.severity}</span>
              <span class="f-id">{f.id}</span>
              <h3>{f.title}</h3>
              <span class="muted small">{fmtPages(f.pages)}</span>
            </div>
            <p>{f.explanation}</p>
            {slides && <FindingSlides finding={f} claims={report.claims} slides={slides} />}
            {f.implied.length > 0 && (
              <table class="implied">
                <caption>What the deck’s own numbers imply</caption>
                <thead>
                  <tr>
                    <th scope="col">Quantity</th>
                    <th scope="col">Implied</th>
                    <th scope="col">Deck says</th>
                  </tr>
                </thead>
                <tbody>
                  {f.implied.map((i) => (
                    <tr key={i.key}>
                      <th scope="row">{i.label}</th>
                      <td>{fmtImplied(i, i.value)}</td>
                      <td>{i.deckValue === undefined ? '—' : fmtImplied(i, i.deckValue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {f.working.length > 0 && (
              <details>
                <summary>Working ({f.tool ?? f.origin})</summary>
                <pre>{f.working.join('\n')}</pre>
              </details>
            )}
            {questionsFor(f).map((q) => (
              <p key={q.id} class="q">
                {audience === 'investor' ? (
                  <>
                    <strong>Ask:</strong> {q.question}
                  </>
                ) : (
                  <>
                    <strong>Fix:</strong> {q.fix}
                  </>
                )}
              </p>
            ))}
            <p class="muted small origin">
              {f.origin === 'rules' || f.origin === 'consistency' ? 'Proven by code.' : f.origin === 'hidden_text' ? 'Found by the hidden-text check.' : f.grounded ? 'Model-found, recomputed by code from quoted numbers.' : 'Model judgement; not every input was found on a slide.'}
            </p>
          </li>
        ))}
      </ol>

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
          <summary>{plural(report.rejected.length, 'model quote')} rejected (not found on the slide)</summary>
          <ul>
            {report.rejected.map((c) => (
              <li key={c.id}>
                “{c.quote}” <span class="muted small">p.{c.page} · {c.verification.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <TraceView run={run} />
    </section>
  );
}
