# Pre-registration of the held-out evaluation

**Held-out set commit:** `10852125253c97bb4914b45ad73c4fb68ba518c5` (2026-12-01 00:14 ET)

## What was fixed before any prompt existed

At that commit the repository held only plumbing: the engine interface, the mock engine, the orchestrator, PDF ingest, the number spotter, the quote verifier and the normaliser. It held **no agent prompts** (Reader, Auditor, Skeptic) and no calculator tools. `git show --stat 10852125` and `git ls-tree -r 10852125 src` show this.

- **Who wrote the set:** an AI subagent with a one-page product description. It was told not to read `src/`, `tests/` or the planning notes, and not to use the web. The lead developer did not read the held-out decks or answer keys before the single evaluation run, and the tooling prints only counts and item ids for this folder.
- **What is in it:** 3 fictional decks, 35 slides in total, 19 planted issues (one of them a hidden-text injection aimed at AI reviewers) and 23 clean items, including traps that look wrong but are right.

| Deck | Sector | Pages | Planted | Clean |
|---|---|---|---|---|
| `molarline` | B2B SaaS for dental clinics | 12 | 8 | 7 |
| `ferrovane` | Climate hardware | 12 | 8 | 8 |
| `plinkery` | Consumer marketplace (near-clean) | 11 | 3 | 8 |

- **Checked at commit time:** `node tools/check-answer-keys.mjs eval/heldout` reports, for every answer-key quote, that pdf.js finds it on one of its listed pages. It does, and every page count matches.

## Rules for the run

1. All prompt and threshold tuning uses only the dev decks in `fixtures/decks/`.
2. The held-out set runs **once**, on the frozen pipeline (planned for 4 Dec 2026), with the live Gemini engine. Every number is published, good or bad, with the pipeline version and model id.
3. No changes to prompts, tools or thresholds after seeing held-out results. If a bug forces a re-run, both runs are published and the change is explained.
4. **Metrics:**
   - **Recall:** the share of planted issues matched by a finding on the same page(s) and in the same category family.
   - **False flags:** findings of medium or high severity on `clean` items, and findings that match no planted item.
   - **Hidden-text catch:** yes or no.
   - **Cost:** calls, tokens and seconds per deck.
5. **Ablation** on the same run: rules only, then + Reader, then + Auditor, then + Skeptic.
6. Matching findings to answer-key items is done by a script, with any manual calls listed in the results file.

## File hashes at registration (SHA-256)

```
5c572afff679bb03f90d835041df97cf9a04d3b515ef77fc9e24adf95113f8a0  eval/heldout/README.md
d7e22c23e785b65a0a4c933f6c91234267c521b50327945d983e68f21b8ce0c7  eval/heldout/ferrovane/answer-key.json
fb7476a2046146437550281c383960672005bbf1461e66ba734d7dda6108eca9  eval/heldout/molarline/answer-key.json
25014e4ecd28f448255323fe25d1f5a085ea0277d557259faeb0becf0903c202  eval/heldout/plinkery/answer-key.json
244f671aafa7b4b1204c95ab4da56c29acf245bbd2d10b41f2a43cfaaf527d7d  eval/heldout/ferrovane/deck.html
24312ec1de5d3686eb4852e22c8edd842f785cc84a1e0e3c2f694372c32e4642  eval/heldout/molarline/deck.html
737f8413dc7eeacb9f4151fdc55cbb4b1c0430666a59d17dd5e808927c8f41dd  eval/heldout/plinkery/deck.html
d0b92c1123bf8ff8e2d3447690d2921ae72955927763692ba3b177fa7b8a9020  eval/heldout/ferrovane/deck.pdf
2137f0e798b9ca001a08ade3e6448bcde707c04e3ff3381fdd57f8772bfa9435  eval/heldout/molarline/deck.pdf
df01d199b5c4b689cb32e1e891e3ce11f220c5dbfb3ffb98a4446740199667f2  eval/heldout/plinkery/deck.pdf
```

## Amendments before the run (2 Dec 2026; no held-out result has been seen)

The free Gemini tier turned out to allow about 20 calls a day per model for the whole project. These changes are about how the run is carried out, not what is measured, and are made before any held-out deck is run:

1. **Ablation by replay (rule 5).** Each deck runs live once, in the full configuration; every answer is recorded. The rows "rules only", "+ Reader" and "+ Auditor" are the same pipeline run on the recorded answers (the configurations are prefixes of the full pipeline, so their requests are identical). "+ Skeptic" is the full run. Nothing is run twice, and the replay makes no live call (tested). Replayed rows show recorded tokens and calls but no real latency.
2. **The run may take more than one day (rule 2).** With about 20 calls a day, three decks need two days. The pipeline, the model and the run label stay the same; a stopped run continues from its recorded answers. Both days' dates are published.
3. **One pinned model, no fallback.** The model id is fixed in `docs/DECISIONS.md` before the run, chosen for reliability on the dev decks, not for any held-out result.
4. **Rule 3 stands:** the first live runs on dev decks found two bugs (see DECISIONS #9); they were fixed before, on dev decks only.
