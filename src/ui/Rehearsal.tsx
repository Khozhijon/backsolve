import { useRef, useState } from 'preact/hooks';
import { replyText, verdictWords, concedes } from '../agents/display';
import { ANSWER_MAX_CHARS, INVESTOR_MAX_ANSWERS, rehearse, type RehearsalTurn } from '../agents/investor';
import type { AnswerFigure } from '../agents/figures';
import { whatIf } from '../agents/whatif';
import type { Engine } from '../engine/types';
import type { PageText } from '../ingest/types';
import type { TokenBucket } from '../orchestrator/rate-limit';
import type { VerifiedClaim } from '../schema/claim';
import type { Finding } from '../schema/finding';

export interface RehearsalSetup {
  /** The engine that answers: a recording for a sample answer, the live model for anything else. */
  engine: () => Promise<Engine>;
  limiter?: TokenBucket;
  /** Ready-made answers a visitor can click on a sample deck, for the next turn of a question. */
  suggestions: (problem: string, turns: string[]) => string[];
  /** Said under the box: what happens to what is typed. */
  note: string;
  /** Shown instead of `note` while recorded suggestions are on offer. */
  chipsNote?: string;
  /** The visitor's tick (age, region, nothing confidential), needed before typed words go to a live model. Suggested answers need none. */
  consent?: { agreed: boolean; set: (agreed: boolean) => void; privacy: string };
}

function figureLine(f: AnswerFigure): string {
  if (f.status === 'on_slides') return `${f.raw}: on slide ${f.pages.join(', ')}`;
  if (f.status === 'computed') return `${f.raw}: follows from the deck by calculation`;
  return `${f.raw}: on no slide${f.nearest ? ` (slide ${f.nearest.page} says ${f.nearest.raw})` : ''}`;
}

const TOOL_WORDS: Record<string, string> = { read_slide: 'Read' };

function Exchange({ turn, finding, claims }: { turn: RehearsalTurn; finding: Finding; claims: VerifiedClaim[] }) {
  const ran = whatIf(finding, claims, turn.figures);
  return (
    <li class="exchange">
      <p class="said">
        <span class="who">You</span> {turn.answer}
      </p>
      {ran.length > 0 && (
        <p class="whatif">
          <span class="who">Code ran your number</span> {ran.join(' ')}
        </p>
      )}
      <div class={`reply ${concedes(turn, finding) ? 'holds' : turn.outcome}`}>
        <span class="who">{turn.byCode ? 'Code' : 'Investor'}</span>
        <span class={`outcome ${concedes(turn, finding) ? 'holds' : turn.outcome}`}>{verdictWords(turn, finding)}</span>
        <p>{replyText(turn)}</p>
        {turn.followUp && <p class="follow">{turn.followUp}</p>}
        {turn.figures.length > 0 && (
          <ul class="figcheck" aria-label="Code checked your figures">
            {turn.figures.map((f) => (
              <li key={f.raw} class={f.status}>
                {figureLine(f)}
              </li>
            ))}
          </ul>
        )}
        {(turn.steps.length > 0 || turn.overruled.length > 0 || turn.evidence.length > 0) && (
          <details class="checked-how">
            <summary>How this reply was checked</summary>
            <ul>
              {turn.steps.map((s, i) => (
                <li key={`s${i}`}>
                  <code>{TOOL_WORDS[s.tool] ?? s.tool}</code> {s.verdict ? <strong>{s.verdict} </strong> : null}
                  <span class="muted">{s.detail}</span>
                </li>
              ))}
              {turn.evidence.map((e, i) => (
                <li key={`e${i}`}>
                  Slide {e.page} says “{e.quote}”
                </li>
              ))}
              {turn.overruled.map((o, i) => (
                <li key={`o${i}`} class="overruled">
                  Code stepped in: {o}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </li>
  );
}

export function Rehearsal({
  finding,
  problem,
  question,
  claims,
  pages,
  turns,
  earlier,
  setup,
  onTurns,
}: {
  finding: Finding;
  problem: string;
  question: string;
  claims: VerifiedClaim[];
  pages: PageText[];
  turns: RehearsalTurn[];
  earlier: string[];
  setup: RehearsalSetup;
  onTurns: (turns: RehearsalTurn[]) => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const abort = useRef<AbortController | null>(null);
  const done = turns.length >= INVESTOR_MAX_ANSWERS || turns.at(-1)?.outcome === 'holds';
  const chips = setup.suggestions(problem, turns.map((t) => t.answer));
  const consent = setup.consent;
  const blocked = consent !== undefined && !consent.agreed;
  /** Once shown, the box stays on screen, so that ticking it does not make it vanish under the pointer. */
  const [asked] = useState(blocked);

  const send = async (answer: string) => {
    const said = answer.trim();
    if (!said || busy || (blocked && !chips.includes(said))) return;
    setBusy(true);
    setError(undefined);
    abort.current = new AbortController();
    try {
      const engine = await setup.engine();
      const out = await rehearse(
        { finding, question, claims, pages, answer: said, history: turns, ...(earlier.length ? { earlier } : {}) },
        engine,
        { signal: abort.current.signal, ...(setup.limiter ? { limiter: setup.limiter } : {}) },
      );
      if (out.turn) {
        onTurns([...turns, out.turn]);
        setText('');
      } else if (out.run.status !== 'cancelled') {
        setError(`The investor did not answer: ${out.error ?? 'the model call failed'}. The free model may be busy; try again shortly.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      abort.current = null;
      setBusy(false);
    }
  };

  return (
    <section class="rehearsal" aria-label="Practise your answer">
      <h4>Practise your answer</h4>
      {earlier.length > 0 && turns.length === 0 && <p class="muted small">Your answer on the last version: “{earlier.at(-1)}” The problem is still here, and the investor remembers.</p>}
      {turns.length > 0 && (
        <ol class="exchanges" aria-live="polite">
          {turns.map((t, i) => (
            <Exchange key={i} turn={t} finding={finding} claims={claims} />
          ))}
        </ol>
      )}
      {done ? (
        <button type="button" class="link small" onClick={() => onTurns([])}>
          Start this question again
        </button>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send(text);
          }}
        >
          <textarea
            aria-label="Your answer"
            rows={2}
            maxLength={ANSWER_MAX_CHARS}
            placeholder={turns.length ? 'Answer the follow-up…' : 'Type what you would say in the room…'}
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          />
          {chips.length > 0 && (
            <div class="chips">
              <span class="muted small">Or try:</span>
              {chips.map((c) => (
                <button key={c} type="button" class="chip" disabled={busy} onClick={() => void send(c)}>
                  {c}
                </button>
              ))}
            </div>
          )}
          {consent && (asked || blocked) && (
            <label class="consent small">
              <input type="checkbox" checked={consent.agreed} onChange={(e) => consent.set((e.target as HTMLInputElement).checked)} />
              <span>
                To send my own words: I am 18 or over and not in the EEA, Switzerland or the UK; my answer holds nothing confidential or personal; and I know it goes with these slides to Google’s Gemini, where human reviewers may read it. <a href={consent.privacy}>Privacy</a>
              </span>
            </label>
          )}
          <div class="send">
            <button type="submit" class="btn" disabled={busy || !text.trim() || blocked}>
              {busy ? 'The investor is checking…' : 'Answer the investor'}
            </button>
            {busy && (
              <button type="button" class="link small" onClick={() => abort.current?.abort()}>
                Stop
              </button>
            )}
            <span class="muted small">{chips.length > 0 && setup.chipsNote ? setup.chipsNote : setup.note}</span>
          </div>
        </form>
      )}
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
