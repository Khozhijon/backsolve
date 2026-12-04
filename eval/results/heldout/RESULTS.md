# Held-out results

Run once on **4 Dec 2026** (03:18 to 03:23 ET), at commit `167d706`, pipeline **0.2.5**, model **`gemini-3.5-flash-lite`**. This is a **lite** model. All three decks went through in one pass: 23 live calls, no retries, no fallback.

Files: `run1/` (one exported report per deck and config, plus the recorded model answers), `run1-score.json` (output of `node tools/score.mjs --keys eval/heldout --results eval/results/heldout/run1`).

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

## Manual calls

None. Matching is by script (same page, same category family), which is lenient, so recall may be generous. The findings have not been re-read by hand.

## Notes

- The false flag is **one** finding: it matches no planted item and it sits on a clean item. The full run also raised one low-severity finding that matched nothing; decision 6 does not count it.
- It is one run on 19 planted issues, so one issue is about 5 points. On the dev decks, which the pipeline was tuned on, it found 10 of 13.
- Replayed rows reuse the recorded answers, so their calls and tokens are real but they have no latency of their own.
