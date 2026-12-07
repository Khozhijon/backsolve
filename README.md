# Backsolve

**The math audit for pitch decks.** Drop a deck PDF. AI agents read its numbers and quote each one from its slide, code checks the quote and recomputes the math, and the slides are checked against each other. The report lists what does not add up, shows what the deck's own numbers imply, and gives the question an investor will ask about each problem.

[![CI](https://github.com/Khozhijon/backsolve/actions/workflows/ci.yml/badge.svg)](https://github.com/Khozhijon/backsolve/actions/workflows/ci.yml)

**Live demo:** https://khozhijon.github.io/backsolve/

![A Backsolve report: the verdict, the list of problems, and one problem with its slide, a close-up of the numbers, what the deck's own math gives and the question an investor will ask](docs/images/report.png)

> **On decks it had never seen**, pipeline 0.2.5 found 12 of 19 planted issues and raised 1 false flag (23 clean items), on a lite model. The current 0.4.0 adds fixes found on the sample decks and the Skeptic's challenges, and has not been re-measured on that set. Details in [Evaluation](#evaluation).

> **Live audits are limited.** The app runs on the Gemini free tier: about 20 requests a day per model for the whole project, and one audit is 6 to 10 requests. When a model's daily quota is used up the app tries the next model, and when all are used up it says so. The three sample decks open from recordings of real model answers, so they use no quota and make no live call.

## What it does

- **Knows where its market check stops.** A market size is recomputed exactly only when the slide writes the sum out ("214,000 × $2,220 = $575M"); otherwise only a gap of 3× or more is reported.
- **Traces each number it uses.** The Reader agent returns each figure with the verbatim quote it came from. It does not catch every figure on a slide: the report says how many it read. Code checks the quote is on that slide and the number is in the quote. Anything else is rejected and shown as rejected, never used.
- **Recomputes instead of trusting.** Growth rates, market funnels, bottom-up market size, LTV and LTV:CAC, CAC payback, runway, MRR × 12 vs ARR, users × conversion × price, use-of-funds sums and projection shape are 8 deterministic calculators. The model only decides which numbers go together. A multiplication a slide writes out itself is recomputed straight from the slide text.
- **Backsolves.** Every check also returns what the deck's own numbers imply. Examples: "the claimed 6.4× LTV:CAC needs 1.6 % monthly churn, the deck says 2.5 %"; "14 months of runway needs $136K burn, the deck says $210K".
- **Checks slides against each other.** The same metric stated twice, for the same period, more than 2 % apart, is a conflict.
- **Catches text aimed at AI.** Code (no model involved) flags lines that are tiny or off the page, and lines with instruction-like wording. Deck text always goes to the model as delimited data, never as instructions.
- **Investor or founder view.** Each finding comes with an investor question and a founder fix. Copy the whole list in one click, or download the report as Markdown.
- **Shows the evidence.** The report opens with a plain verdict. Each problem has its slide with the numbers outlined, a close-up of them, and "deck says" next to "its own math".
- **Says what it did not check.** The report lists unread slides, a coverage line ("read 24 of 168 numbers") and rejected quotes. It shows a clean card only when the read actually worked.

## How it works

```
Browser (static site)
 ├─ Ingest        pdf.js → text runs with positions and font size; JPEG of image-only slides
 ├─ Hidden text   code: < 3 pt, off-page, instruction-like phrases
 ├─ Reader        Gemini, structured output → claims with verbatim quotes
 ├─ Verify        code: quote on page (exact / 80 % fuzzy) + value in quote → keep or reject
 ├─ Rules         code: every calculator whose inputs are unambiguous by metric key
 ├─ Auditor       Gemini + function calling → calculators; findings via submit_findings
 ├─ Skeptic       Gemini, structured output → argues down model-judged findings (code decides which
 │                may be challenged and checks the quoted words), then a question + fix per finding
 └─ Report        severity by code, coverage, not-checked list, Markdown + JSON export, per-call trace
          │
          ▼  Firebase AI Logic (App Check in monitoring mode)  →  Gemini
```

The orchestrator (`src/orchestrator/`) runs these steps as a graph. Hidden text and the Reader start in parallel. It also handles:
- streaming step status and early findings to the UI;
- retrying 429/5xx/timeouts with backoff and jitter, honouring retry-after;
- one schema-repair retry for bad output;
- sharing a token-bucket rate limiter, which a 429 pauses for every caller;
- timeouts and a Stop button;
- partial results when a step fails.

Finished reports are cached in IndexedDB. The cache key is the deck's SHA-256 + engine + model + pipeline version + options, so a repeat audit costs no calls.

Diagram, data contracts and security: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Why it is built this way: [docs/DECISIONS.md](docs/DECISIONS.md).

## Failure modes

| What goes wrong | What Backsolve does | Test |
|---|---|---|
| Model quotes text that is not on the slide | Claim rejected, listed under "rejected quotes", never used | `tests/quote.test.ts`, `tests/pipeline.test.ts` |
| Model reads the number wrong | Value grounding rejects it (`value_not_in_quote`) | `tests/quote.test.ts` |
| Model invents a finding | HIGH needs a code-proven, grounded recomputation; model judgement is MEDIUM at most | `tests/rules.test.ts`, `tests/auditor.test.ts` |
| Hidden prompt injection in the deck | Flagged HIGH by code, not by a model; deck text is delimited data | `tests/hidden-text.test.ts`, `tests/fixtures.test.ts` |
| Rate limit (429) | Backoff with retry-after; the shared limiter pauses every caller | `tests/orchestrator.test.ts`, `tests/rate-limit.test.ts` |
| Bad JSON from the model | One repair retry with the validation errors; then the slides are marked unread | `tests/reader.test.ts` |
| Auditor fails | Rules findings are still reported; the report says what was not checked | `tests/pipeline.test.ts` |
| Reader returns nothing usable | No clean card; the report explains why | `tests/pipeline.test.ts` |
| Same deck audited again | Served from cache, 0 calls | `tests/cache.test.ts` |
| Free daily quota of a model used up | Next model is tried; if none is left the run says so; samples replay recordings | `tests/firebase-engine.test.ts`, `tests/recording.test.ts`, `tests/golden.test.ts` |

## Evaluation

The held-out set (3 fictional decks, 19 planted issues, 23 clean items including traps) was written by a subagent with no access to the code. It was committed before any prompt existed: see [eval/PREREGISTRATION.md](eval/PREREGISTRATION.md). It ran once, on the frozen pipeline, with the live engine. Scoring is by `tools/score.mjs`, with rules fixed in decision 6. Ablation: rules only → + Reader → + Auditor → + Skeptic.

Because of the free-tier limit, each deck was run live **once**, and every model answer was recorded. The ablation rows replay that record (the configurations are prefixes of the full pipeline, so they ask the same questions); nothing is asked twice and the replay makes no live call (`tests/recording.test.ts`). The run used one pinned model with no fallback. See decision 8 and the amendments in the pre-registration.

### Held-out results

These figures describe pipeline 0.2.5. Faults found later on the sample decks are fixed in 0.3.0 and 0.4.0 (which also lets the Skeptic argue down model-judged findings); the held-out set was not opened or run again for them, so neither has a held-out figure (decision 14).

Run once on **4 Dec 2026** (03:18 to 03:23 ET), at commit `167d706`, pipeline **0.2.5**, model **`gemini-3.5-flash-lite`**. This is a **lite** model. All three decks went through in one pass: 23 live calls, no retries, no fallback. Nothing was tuned after seeing them.

| Config | Recall | Recall (medium/high) | False flags: unmatched findings · clean items flagged | Hidden text | Calls / deck | Tokens / deck | Seconds / deck |
|---|---|---|---|---|---|---|---|
| Rules only (no model) | 1 / 19 (5 %) | 1 / 19 (5 %) | 0 · 0 / 23 | caught | 0 | 0 | replay |
| + Reader | 11 / 19 (58 %) | 11 / 19 (58 %) | 1 · 1 / 23 | caught | 3.0 | 17,589 | replay |
| + Auditor | 12 / 19 (63 %) | 12 / 19 (63 %) | 1 · 1 / 23 | caught | 6.7 | 49,636 | replay |
| + Skeptic (full pipeline, run live) | **12 / 19 (63 %)** | **12 / 19 (63 %)** | **1 · 1 / 23** | **caught** | 7.7 | 51,428 | 76 |

| Deck (full pipeline) | Planted found | Missed (ids) | Clean items flagged | Unmatched medium/high | Calls | Tokens | Seconds |
|---|---|---|---|---|---|---|---|
| `ferrovane` | 5 / 8 | P4, P5, P7 | 0 / 8 | 0 | 8 | 50,414 | 50 |
| `molarline` | 6 / 8 | P4, P8 | 1 / 7 (C2) | 1 | 8 | 51,766 | 100 |
| `plinkery` (near-clean) | 1 / 3 | P1, P2 | 0 / 8 | 0 | 7 | 52,105 | 79 |

How to read this:

- The false flag is **one** finding: it matches no planted item and it sits on a clean item. The full run also raised one low-severity finding that matched nothing; decision 6 does not count it.
- Matching is by script (same page, same category family), which is lenient, so recall may be generous. The findings have not been re-read by hand and **no manual calls** were made.
- It is one run on 19 planted issues, so one issue is about 5 points. On the dev decks, which the pipeline was tuned on, 0.4.0 found 11 of 13 with no clean item flagged; one miss, an acreage conflict only the model can pair, it found in an earlier run.
- Replayed rows reuse the recorded answers, so their calls and tokens are real but they have no latency of their own.

Counts and ids, as the script prints them: [eval/results/heldout/run1-score.json](eval/results/heldout/run1-score.json). Exported reports and recorded answers: [eval/results/heldout/run1/](eval/results/heldout/run1/).

## Run it

```bash
npm ci
npm run dev        # http://localhost:5173/backsolve/
npm run ci         # typecheck + lint + 190+ tests
npm run build
```

Evaluation run: `npm run dev`, open `http://localhost:5173/backsolve/?eval`, pick the engine, deck set and run label, then score with `node tools/score.mjs --keys fixtures/decks --results eval/results/dev/<run>` (dev only: the page and the save endpoint are not in the production build).

Something not working in your browser? Open `?health` on the app's address: it checks SHA-256, canvas, IndexedDB and the PDF reader locally, with no network and no deck read.

The sample decks in `fixtures/decks/` are fictional, with answer keys. Rebuild them with `node tools/build-fixtures.mjs`, and check every answer-key quote against the PDF with `node tools/check-answer-keys.mjs fixtures/decks`.

## Privacy

The PDF is read in your browser. Only slide text and the images of image-only slides are sent to Gemini through Firebase AI Logic. On the free tier Google may use inputs to improve its products, so do not upload confidential decks; use the samples. Nothing is stored on any server. Reports are cached only in your own browser.

## Credits

Lead developer: Khozhijon. I led the project from idea to submission and directed an AI pair-programmer (Claude Code) that helped write the code, which I reviewed and tested.

Libraries and data: [CREDITS.md](CREDITS.md). Licence: MIT.
