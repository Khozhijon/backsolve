# Architecture

Backsolve is a static web app. There is no server of our own: the browser reads the PDF, runs the agents and the
checks, and calls Gemini through Firebase AI Logic. Why it is built this way: [DECISIONS.md](DECISIONS.md).

```mermaid
flowchart LR
  PDF[Pitch deck PDF] --> Ingest[Ingest: pdf.js<br/>text runs, positions, font sizes,<br/>images of image-only slides]
  Ingest --> Hidden[Hidden-text check<br/>code]
  Ingest --> Reader[Reader<br/>Gemini, structured output]
  Reader --> Verify[Verify<br/>quote on the slide, value in the quote]
  Verify --> Rules[Rules<br/>calculators in code]
  Rules --> Auditor[Auditor<br/>Gemini + function calling]
  Auditor <--> Tools[(8 calculator tools)]
  Hidden --> Merge[Merge and number findings]
  Rules --> Merge
  Auditor --> Merge
  Merge --> Skeptic[Skeptic<br/>Gemini: challenges model findings, then question and fix]
  Merge --> Report[Report<br/>severity by code, coverage,<br/>not-checked list, trace, JSON]
  Skeptic --> Report
  Report --> Investor[Investor<br/>Gemini + function calling,<br/>on each answer you give]
  Investor <--> Tools
  Report --> Memory[(Memory in the browser<br/>drafts, answers, set-aside notes)]
  Memory --> Report
  Reader & Auditor & Skeptic & Investor -.-> Firebase[Firebase AI Logic] -.-> Gemini[Gemini Developer API]
```

## Who does what

| Part | Kind | Job | May it invent a number? |
|---|---|---|---|
| Ingest (`src/ingest`) | code | Text with positions and font sizes; a JPEG only for slides with almost no text | no |
| Hidden-text check | code | Tiny (under 3 pt), off-slide or instruction-like text | no |
| Reader (`src/agents/reader.ts`) | model | Lists numeric claims with a verbatim quote, 4 slides per call | no: every claim is checked next |
| Verify (`src/verify`) | code | Quote must be on the slide (exact, 80% fuzzy with every number exact, or a table cell as row label + value in the claim's year column); value must be in the quote | no |
| Rules (`src/audit/rules.ts`) | code | Runs every calculator whose inputs are unambiguous; recomputes multiplications a slide writes out; finds cross-slide conflicts | no |
| Auditor (`src/agents/auditor.ts`) | model + tools | Looks for what rules missed; asks the calculators; at most 6 rounds | no: findings need a tool result, repeats of code findings are dropped |
| Skeptic (`src/agents/skeptic.ts`) | model | Argues against findings that rest on model judgement or a source line, then one investor question and one founder fix per finding | no: uncited or unknown ids are dropped; a challenge counts only if code allows that finding and the quoted words are on its slide |
| Report (`src/pipeline`) | code | Severity from origin, verdict and grounding; what was read and what was not | no |
| Figures (`src/agents/figures.ts`) | code | Sorts each figure in a founder's answer: on a slide (and which), computed from the slides, or new | no |
| Investor (`src/agents/investor.ts`) | model + tools | Judges an answer and asks the next question; calculators and `read_slide`; at most 4 rounds | no: a reply with an unbacked figure is sent back; quotes must be on the slide; code can lower its verdict |
| Memory (`src/memory`) | code | Recognises a later draft by its figures; fixed / still there / new; keeps answers and set-aside reasons | no |

Calculators (`src/tools`): `growth_rate`, `market_funnel`, `bottom_up_market`, `unit_economics`, `runway`,
`revenue_math`, `share_sum`, `projection_shape`.

## Data contracts

Schemas are in `src/schema` (zod). A **claim** is `{page, quote, statement, kind, metric, value, unit, period, source, from}`
plus the verifier's result. A **finding** is `{category, severity, origin, verdict, title, explanation, claimIds, pages,
working, implied, grounded}`. Model output that does not fit the schema gets one repair request; what still does not fit
is dropped and listed.

## Orchestrator

`src/orchestrator` runs the steps as a dependency graph in the browser:

- hidden-text check and Reader start together; early findings stream to the screen;
- 429, 5xx and timeouts are retried with backoff and jitter, honouring the retry delay the API sends;
- one shared rate limiter (5 calls a minute, burst 4), paused for everyone by a 429;
- a time limit per call, and a Stop button;
- a failed step does not lose the others: the report says what was not checked.

## Engines

One interface (`src/engine/types.ts`), four implementations:

| Engine | Used for |
|---|---|
| Firebase (live Gemini) | the public app |
| Fallback | next model when one model's free daily quota is used up, stays silent for 60 s, or fails twice with a server error (never in the evaluation) |
| Recording | record each live answer once; replay the sample decks, the suggested rehearsal answers and the ablation rows with no live call |
| Mock / scripted | tests and local development; not in the production build |

## Quotas

The free Gemini tier allows about 20 requests a day per model and 5 a minute, for the whole project. One audit is
about 7 to 15 requests, and one rehearsal answer 1 to 4 more. See decisions 7 and 8.

## Security and privacy

- Deck text is untrusted input: it is passed as delimited data, and an instruction inside a deck is itself a finding.
- The model never does arithmetic and cannot raise a finding's severity.
- The web config in the bundle is public by design (it identifies the project). Access control is Firebase App Check
  with a reCAPTCHA Enterprise key for this site: every live call carries a token. The server side only monitors it until Google enforces it on 21 January 2027.
- No server of ours receives or stores the deck. Slide text and images of image-only slides go to Gemini; on the free
  tier Google may use them to improve its products. Hidden text is found by font size, position and instruction wording; text coloured like its background is not detected. Reports are cached only in the visitor's browser (IndexedDB), and rehearsal answers and notes in its local storage. A live upload is asked for only after the visitor confirms age, location and the deck's contents; `public/privacy.html` says what is sent.

## Failure handling and tests

The table of failure modes and the tests that cover them is in the [README](../README.md#failure-modes).
`npm run ci` runs the typecheck, the linter and the tests with no API key.
