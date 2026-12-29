# Decisions

Short records of the choices that shape Backsolve. Each says what was decided, why, and what it costs. Newest last.

## 1. The model never does arithmetic

**Decision.** Gemini reads slides and picks which numbers belong together. Every calculation (growth, LTV, runway, MRR × 12, sums) runs in TypeScript calculators (`src/tools/calculators.ts`) with named, commented thresholds. The model reaches them only through function calls whose inputs are validated by zod.

**Why.** Language models get multi-step arithmetic wrong often enough to make a math audit useless. Code is cheap to test: every calculator has unit tests (`tests/calculators.test.ts`).

**Cost.** A check exists only if someone wrote its calculator. Problems outside the 8 tools are reported as model judgement and can be MEDIUM at most (see 5).

## 2. The orchestrator runs in the browser

**Decision.** There is no backend of our own. Ingest, the step graph, retries, rate limiting and the report cache all run in the page (`src/orchestrator/`, `src/pipeline/`). The only network calls go to Gemini through Firebase AI Logic.

**Why.** Decks stay on the user's machine except for the slide text and images sent to the model. Nothing to host, nothing that stores decks, no server bottleneck: each visitor's browser is its own worker.

**Cost.** All visitors share one model quota. A token-bucket limiter in each browser tab (`src/orchestrator/rate-limit.ts`) paces that tab's calls (it knows nothing of other visitors), a 429 pauses every caller in the tab, and finished reports are cached by deck hash so a repeat costs no calls. The orchestrator is plain TypeScript with the engine injected, so it can move into a queue worker unchanged if that ever becomes necessary.

## 3. Every claim is grounded twice: quote and value

**Decision.** The Reader must return the verbatim quote each number came from. Code then checks that (a) the quote is on that slide (`src/verify/quote.ts`) and (b) the parsed value can be derived from the quote. A claim failing either check is rejected: it stays in the trace and the "rejected quotes" list, never in a finding.

**Fuzzy match threshold: 80 %, not the planned 90 %.** Every number token in the quote must match exactly; at least 80 % of all tokens must match (`FUZZY_MIN_OVERLAP = 0.8`). With 90 %, one extra word in a 7-word quote already failed, which rejected honest quotes whose only difference was a label the model added. Value grounding re-checks the number against the slide text, so the looser word rule cannot let a wrong number through.

**Clean card needs a working Reader.** A deck is shown as clean only if there are no high or medium findings, every slide was read, and the Reader produced verified claims with no more rejected than kept. Before this rule, a run where every quote was rejected showed "no problems found" (`tests/pipeline.test.ts`, "no clean card when the Reader returns nothing usable").

## 4. Firebase AI Logic instead of a shipped API key

**Decision.** The page calls Gemini through Firebase AI Logic. The Gemini key stays on Google's side, which is the place for App Check to limit calls to the real site. Since 28 Dec 2026 the app sends an App Check token (reCAPTCHA Enterprise). Firebase still only monitors the API, so it does not stop other callers until Google enforces it on 21 Jan 2027. A localhost debug token is never committed.

**Why.** A static site cannot hide a key. A proxy server would bring back everything decision 2 removes.

**Cost.** The project depends on Firebase's free tier and its rate limits. If the quota runs out, the UI says so, and the bundled sample decks can still be opened from cached reports.

**Model, pinned.** `gemini-3.5-flash-lite` (`src/engine/firebase.ts`). The plan was `gemini-3.8-flash`, but on 2 and 3 Dec it answered HTTP 500 "high demand" or ran out of its free daily quota within a few calls, so the lighter model that answered was pinned for the samples and the held-out run (decision 11). The public app falls back to other models when the pinned one cannot answer; the evaluation never does. `temperature` is not sent: Gemini 3.x ignores it. Thinking tokens count as output tokens in the trace.

**What the engine adds to the model's turns.** Gemini 3 attaches a `thoughtSignature` to each function call and wants it back with that call; it is carried through `FunctionCall` and the Auditor's history. Tool results go back in a `user` turn (the Gemini Developer API rejects role `function`). Errors are mapped to our kinds: a 429 that says the service is overloaded is `server` (so the fallback chain moves on; found 7 Dec, when a live audit lost 8 slides waiting on a full model), other 429 is `rate_limit`, a daily-quota 429 is `quota` (never retried), 5xx is `server`, 400 goes to the repair path, 401/403 is `auth`, a safety block is `safety`.

**App Check state.** The setup wizard switched App Check to "Basic - Enforced" by itself, which refused every call with 401; it was set back to monitoring on 2 Dec. On 28 Dec a reCAPTCHA Enterprise key was created and registered (`RECAPTCHA_ENTERPRISE_SITE_KEY` in `src/engine/firebase-config.ts`). The API is still monitoring; Google enforces it automatically on 21 Jan 2027.

## 5. Precision over recall

**Decision.** Severity is assigned by code, not by the model (`src/audit/severity.ts`):
- **HIGH** only for a conflict or recomputation proven by code beyond a named threshold, with every input grounded on a slide;
- **MEDIUM** at most for model judgement;
- **LOW** for unsourced figures.

The Skeptic's questions must cite existing finding ids, or they are dropped.

**Why.** An investor who sees one false HIGH stops trusting the rest. Missing a subtle problem is cheaper than inventing one.

**Cost.** Some real problems will show as MEDIUM or be missed. The held-out evaluation measures both recall and false flags so this trade-off is visible.

## 6. How the held-out run is scored (fixed before the run)

**Decision.** `tools/score.mjs` scores exported reports against answer keys. It prints counts and ids only, never quote text.
- **Match:** a finding matches a planted item when they share a page and their categories are in the same family:
  - consistency: cross-slide conflict, arithmetic, share sum;
  - unit economics;
  - runway;
  - market: funnel, bottom-up;
  - growth: growth, aggressive projection;
  - sourcing;
  - hidden text.
- **Recall:** planted items with at least one matching finding. Reported twice: any severity, and medium/high only.
- **False flags:** medium/high findings that match no planted item, plus clean items hit by a medium/high finding that cites one of the item's quotes.
- **Hidden-text catch:** yes or no.
- **Cost:** calls, tokens, seconds and retries per deck, from the exported trace.
- **Ablation configs** (`ABLATION` in `src/pipeline/pipeline.ts`):
  - `rules`: no model at all. Without the Reader there are no claims, so only what code reads straight from the slides runs: the hidden-text check and, from 0.3.0, written-out multiplications. This is what code alone catches.
  - `reader`: + Reader, quote check, calculators and the slide-to-slide check.
  - `auditor`: + Auditor.
  - `full`: + Skeptic. The Skeptic only writes questions, so its recall equals `auditor`; it shows up in cost.
- **Transport:** the live engine runs in the browser, so the run uses a dev-only page (`npm run dev`, then `?eval`). The dev server serves the decks by folder name and saves each `{report, trace, config}` to `eval/results/<set>/<run>/`, never overwriting. The page shows counts and ids only. The as-of year is fixed at 2026.

**Why.** `eval/PREREGISTRATION.md` names the metrics but not the matching details. They are fixed here, and tested on the dev decks only (`tests/score.test.ts`), before the held-out decks are ever opened. Families exist because a cross-slide ARR/MRR conflict may come out of the consistency check (`cross_slide_conflict`) or out of a calculator (`arithmetic`). Both are the same catch.

**Cost.** Page plus family is a lenient match: a finding on the right slide about the wrong number in the same family would count. Any such case found when reading the results is listed in the results file as a manual call, as the pre-registration requires.

**Two behaviours of the scorer, noted on 27 Dec after a review; the script was not changed and nothing was re-scored.**
- A finding that matches a planted item is never also counted against a clean item, even if one of the quotes it cites belongs to that clean item. So a finding that pairs a planted figure with a correct one adds no false flag.
- Low-severity findings are left out of the false-flag counts; the script lists unmatched ones separately.

## 7. Rate limit: 5 calls a minute

**Decision.** `DEFAULT_RPM = 5`, `DEFAULT_BURST = 4`.

**Why.** Measured on the live engine (2 Dec): the Gemini Developer API free tier answers 429 above 5 requests a minute per model, and stops at about 20 requests a day per model, counted for the whole Firebase project. The first value (10) was a guess made before the engine ran live.

## 8. The free tier is the binding constraint, so live answers are recorded once

**Facts.** About 20 calls a day per model for the whole project (daily counter resets at midnight Pacific); one audit is about 7 to 15 calls. A public visitor therefore gets only a few live audits a day.

**Decisions.**
1. **Public app:** `FallbackEngine` moves to the next model when one model's daily quota is used up, and, since the first check of the deployed site (2 Dec), also when a model stays silent for 60 s or fails twice with a server error: there the main model was out of quota, the next one never answered, and every retry went back to it. The order is now by what answered reliably (`gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3.6-flash`); `gemini-4-hydrogen` is dropped. The sample decks are also meant to open from recorded answers (`RecordingEngine` in strict replay), so a judge always sees a real run without spending quota. The README says plainly that live audits are limited.
2. **Evaluation:** each deck runs live **once**, in the full configuration, and every answer is saved at once (`<deck>.recording.jsonl`). The ablation rows (rules, + Reader, + Auditor) are produced by **replaying that record**: the configurations are prefixes of the full pipeline, so their requests are identical and hit the record; nothing is asked twice. The Skeptic runs after the Auditor and does not change what is found, only what is asked, so "+ Skeptic" is the full run. A test (`tests/recording.test.ts`) checks that the replayed configs make no live call and find what the full run found.
3. **No fallback in the evaluation:** the held-out run uses one pinned model (`firebase-pinned` engine, enforced by the runner).
4. **Resume:** a run stopped by the daily quota continues with the same run label on a later day; saved configs are skipped and recorded answers reused. This does not change the pipeline or the model.

## 9. What the first live audit found (2 Dec, dev deck platewren, gemini-3.5-flash-lite)

- The Developer API rejects role `function` for tool results (HTTP 400). Tool results go back as a `user` turn. Found only by running live; the mock cannot show it.
- The Reader gave a target ("3,000 restaurants live") and an industry margin ("pre-tax margin is 4.8%") the company's own metric keys, which made two false consistency findings. Fixed by a Reader rule (target_/forecast_/industry_/competitor_ keys) and a consistency guard that skips a pair when only one side reads as a target, forecast or benchmark. Pipeline version 0.2.1.
- A use-of-funds error shown by both the shares and the dollar amounts is one finding.
- Result after the fixes: 6 of the 7 planted errors found, none of the 4 trap items flagged. Missed: the chart-reading growth error (25% month-over-month that is quarterly). These are dev-deck numbers, used to tune, and are not the evaluation.

## 10. What the first audit on the deployed site found (2 Dec, dev deck platewren)

- 39 s and 7 calls on `gemini-3.5-flash-lite`. The chart-reading growth error was caught this time, by the code check added in pipeline 0.2.2.
- False alarm: "our 12 metros" and the plan's "20 metros" got the same target key. Two targets or benchmarks are now compared only when the slides give them the same period in the same words.
- Missed this run: a market size that does not multiply out (214,000 × $2,220 shown as $575M), which only the model Auditor was checking. When a slide writes the multiplication, code now reads it and checks it. Reading it from the Reader's quote (0.2.3) was not enough: on the next live run the quotes held only the figures. Code now reads the equation from the slide's own text and ties it to the market claim by its result (0.2.4). On the three dev decks it clears the four correct written products and flags the planted one.
- Dev-deck numbers, used to tune; not the evaluation.

## 11. The pinned model: `gemini-3.5-flash-lite` (3 Dec, fixed before the held-out run)

Chosen on reliability first, then dev-deck results. No held-out deck has been run or read for this choice.

| Model | Reliability seen (2–3 Dec, free tier) | Dev deck platewren, 7 planted errors |
|---|---|---|
| `gemini-3.8-flash` | HTTP 500 "high demand" on 2 Dec and again right after the quota reset on 3 Dec; daily quota gone within a few calls | no complete run |
| `gemini-3.6-flash` | silent past 40–60 s on 2 Dec; HTTP 500 "high demand" on 3 Dec | no complete run |
| `gemini-3.5-flash-lite` | answered every time, usually within seconds | 6 of 7, none of the 4 trap items flagged (pipeline 0.2.1); 6 of 7 on the deployed site with pipeline 0.2.4 |
| `gemini-3.1-flash-lite` | answered, but slow reader calls (20–40 s) | 5 of 7 |
| `gemini-4-hydrogen` | HTTP 500 or 429 on almost every call | no complete run |

- `GEMINI_MODEL` is the one constant for both the evaluation (`firebase-pinned`, no fallback) and the first model of the public app. The public chain after it: `gemini-3.1-flash-lite`, `gemini-3.6-flash`, `gemini-3.8-flash`.
- This is a lite model. The results will say so; a larger model might find more, and could not be measured here because it did not answer reliably.
- Public visitors share the project's daily quota with the evaluation, so the held-out run starts right after the reset (03:00 ET).

## 12. Last tuning on dev decks before the freeze (3 Dec, pipeline 0.2.5)

The first recording of all three dev decks on the pinned model (pipeline 0.2.4) found 10 of 13 planted errors, but also raised 5 medium or high findings that matched nothing: four of them on `lessonmoor`, the deck with no planted error. Causes and fixes, all in code:

- A yearly run-rate ("$17.3M GMV run-rate") was compared with a monthly figure ($1.44M). Such a pair now agrees if it matches once annualised.
- An hourly session price was keyed as monthly revenue per user, and a renewal rate as churn. Code now corrects the key when the slide's own words show it ("/ hour", "session price", "renewal rate").
- A "Total 100%" row was added into the use of funds.
- The model submitted a sum it had done itself, with no calculator behind it. Findings in purely arithmetic categories are now dropped without a tool result.

Recorded again (the Reader's answers replayed, only the changed requests asked live: 7 calls): **10 of 13 planted found, no clean item flagged, no unmatched medium or high finding, no finding on the clean deck.** Still missed: an unsourced headline statistic, a pipeline-revenue multiplication and one cross-slide acreage conflict. These are the decks the pipeline was tuned on, so the numbers say nothing about unseen decks; that is what the held-out run is for. The sample decks in the app replay this recording (`fixtures/golden/`).

## 13. The held-out run (4 Dec, pipeline 0.2.5)

**Done as registered:** one run, all three unseen decks, `gemini-3.5-flash-lite` (a lite model) pinned with no fallback, commit `167d706`. 23 live calls, no retries; it fitted into one day, not the two that were planned.

**Result (full pipeline):** 12 of 19 planted issues found (63 %), all of them at medium or high severity; 1 false flag, on one of the 23 clean items; the hidden-text injection caught. Rules only: 1 of 19. + Reader: 11. + Auditor: 12. + Skeptic: 12, as expected, since it only writes questions. Table: README, "Evaluation", and `eval/results/heldout/RESULTS.md`.

**What it says.**
- The drop from the dev decks (10 of 13) is what tuning on those decks costs. The held-out figure is the one to quote.
- On these decks the Reader with the code checks did most of the work. The Auditor added one issue for 11 more calls.
- Without a model the app finds only the hidden text.

**Not done, on purpose:** no prompt, threshold or tool change after seeing the numbers, and no second run. The misses are listed by id only.

## 14. Fixes made after the held-out run are not measured by it

**Decision.** The held-out numbers in the README were measured once, on pipeline 0.2.5, and stay exactly as they were. A review on 7 Dec found real faults on the public development samples; 0.3.0 fixes them. The held-out set was not opened, not re-run and not used to choose or tune any of these fixes, so there is no held-out figure for 0.3.0.

**What changed in 0.3.0.**
- Table cells quoted as row label + value ("Revenue $1.4M") are accepted when the label starts a table row and the value sits in the claim's year column. They were rejected before.
- LTV is rebuilt from yearly contract value and yearly churn when the deck works per year; the model no longer converts periods itself. LTV ÷ CAC is checked even when LTV cannot be rebuilt. Before, the Siltbeacon sample reported 5.4× where its own figures give 5.7×.
- A multiplication a slide writes out with a share or three factors ("3,200 × 18% × $4,900 = $4.1M") is recomputed by code.
- "Deck says" is shown only for a figure that is on the deck, and a comparison card only where something disagrees.

**Cost.** The measured numbers describe the previous version. A new held-out set would be needed to measure this one.

## 15. The Skeptic may argue a finding down; code decides which (7 Dec, pipeline 0.4.0)

A review found two false findings on the public samples ("no source" beside a printed source) and an unreadable one written by the Auditor. Writing questions about whatever it was given, the Skeptic could not stop any of them.

**Decision.** In its one call the Skeptic first challenges findings that rest on model judgement (the Auditor's, unless a calculator proved them from quoted numbers) or on the model's reading of a source line. A challenge needs words copied from one of the finding's slides; code checks they are there. Arithmetic proven from quoted numbers and hidden text cannot be challenged, so text planted in a deck cannot talk the audit out of them. A finding argued down leaves the list but stays in the report with the argument. The same version fixes the causes directly: code looks for a citation on the slide before saying there is none, and a cross-slide judgement shows the quoted lines instead of the model's sentence.

**Also in 0.4.0.** The quote check no longer trusts the model's `from: "image"` (a made-up figure marked that way passed before); findings built on picture slides are at most MEDIUM.

**Cost.** A model can now remove a finding it should have kept. On the dev decks it has challenged nothing so far, so the benefit is not shown by any measurement, and the held-out numbers are from before this change.

## 16. The rehearsal: a model asks, code limits what it may conclude (7 Dec)

A list of errors stops where a founder's real problem starts: saying something about them in the room. The Investor
agent judges a typed answer and asks the next question. Left alone, a model is easy to talk round and happy to supply
numbers, so code decides three things it cannot: figures in the answer are sorted before the model sees them; a reply
with a figure nothing backs is sent back; and the best verdict is not available when the answer rests on a new figure,
cites no slide, or argues with a sum code redid. When the agent cannot finish within its rounds, code writes the reply
and says so. These rules are covered by tests, not by a measurement: how good the questions are has not been scored.
The audit prompts did not change, so the pipeline stays 0.4.0.

Display only, code also runs a new figure through the finding's own sum (a written multiplication, or cash ÷ burn) and says whether it would close the gap. It changes no verdict and no request to the model.

## 17. Memory across drafts is code, and stays in the browser (7 Dec)

A later draft is recognised when at least half of the figures of the smaller audit reappear. A problem is "the same"
when its kind and title match, which is plain and predictable but would call a problem fixed and a new one added if a
check changed its title. No model call is needed, so the comparison costs no quota. The sample's second draft is a
separate deck in `fixtures/versions/`, outside the dev and held-out sets, so no evaluation figure depends on it.

## 18. What a review changed: fewer confident wrong claims (27 Dec, pipeline 0.4.1)

A second review built ordinary, correct slides that the code called "serious", and ways to get a wrong claim past it. Where code cannot tell, it now says less.

**What changed.**
- A quote must stand on the slide as written: not cut out of a longer number, its figures in the quoted order, no "not" left out. Month names are whole words.
- Not compared, or not called serious: use-of-funds lines repeated on a second slide or broken down with "of which"; thirds rounded to 99%; ARR and MRR of different dates, or contracted ARR; a capped LTV; paying customers against all customers; a quarter against a year; a runway that counts a new raise (at most "to check").
- Newly said, at most "to check": a growth rate that compounds well past the series, and a CAC larger than the LTV.
- An Auditor result is HIGH only when each figure is in the place its own claim names, with the right period. Two problems with one title keep separate notes.
- Code writes the advice for anything it proved: recorded model advice had suggested changing measured figures. A rehearsal "holds" needs a real quote, and a number only a calculator was fed backs nothing.
- Hidden text is not read by the checks, the Skeptic or the Investor. Visible sentences about AI are flagged only when they give it an order, and are no longer called hidden.

**Recordings.** No prompt, schema or tool declaration changed, so the recorded model answers for the sample decks still match their requests; only their version stamp moved. The sample reports have the same findings and severities as before; the advice lines changed.

**Cost.** Each guard is also a way to miss a real error: an ARR stated for the wrong month, a "capped" LTV that is wrong, a runway that leans on a raise that will not come. None of this is measured: the held-out set was not opened or run.

## 19. Say less when two figures may not be the same thing (27 and 28 Dec, pipeline 0.4.2 to 0.4.5)

Two comparison runs (`eval/fresh/RESULT.md`, `eval/REAL-DECKS.md`) and one more review showed confident findings that were wrong.

**What changed.**
- 0.4.2: fewer false "serious" findings, stricter quote checks, advice never changes actuals, and each finding says what would have to be true.
- 0.4.3 and 0.4.4: two figures are compared only when code can show they are the same thing. A table header scales its cells, growth rates and projections need one series, and a conflict across slides needs the same period and scope.
- 0.4.5: a bound such as "18+ months" or "5x+" is read as a bound, quarterly and yearly figures are converted or left alone, an assumed input never makes a finding serious, the report lists what it did not compare, and a problem counts as fixed only when the old words or figures are gone.

**Cost.** As in decision 18, each guard is also a way to miss a real error. The fixes were made after seeing the decks that exposed the faults, so no unseen deck has measured them.
