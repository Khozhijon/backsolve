# Result: full pipeline against one plain prompt (28 Dec 2026)

Run once, pipeline 0.4.2 (commit 1051fca), `gemini-3.5-flash-lite` for both, as fixed in `PREREGISTRATION.md`. Raw results: `eval/results/fresh/run1/`.

## By the scoring script (`tools/score.mjs`)

| | Full pipeline | One prompt |
|---|---|---|
| Planted problems found (of 19) | 8 | **12** |
| Clean items flagged (of 35) | 2 | 4 |
| Serious findings matching no planted problem | 3 | 4 |
| Model calls | 28 | 3 |
| Tokens | about 186,000 | about 12,000 |

## Read by hand afterwards

The script matches by slide and type of problem, so it credits findings that are about something else. Read one by one against the keys:

| | Full pipeline | One prompt |
|---|---|---|
| Planted problems really found (of 19) | 6 | 9 |
| Serious or medium findings that are wrong | 12 | 7 |

- berthwell: full 3 real (one of them scored as a miss by the script), 2 wrong; one prompt 4 real, 1 wrong.
- snoutwell: full 3 real, 0 wrong; one prompt 4 real, 3 wrong.
- yardlatch (nearly clean): full **0 real, 10 wrong**, although the script reports 3 of 3; one prompt 1 real, 3 wrong.

The single prompt did better on these decks, at about a tenth of the calls.

## Why the pipeline was wrong

Nearly all wrong findings are cross-slide "conflicts" between figures of different things that the Reader gave one label: rows of a cohort table read as the company's ARR, an industry's branch count against the company's own, a yearly loss read as the market size, "2 h 24 min" against "1 h 48 min" (before and after) read as 2 and 1, an annual figure labelled monthly. One more is a lifetime value the slide deliberately limits to six years.

## After the result: version 0.4.3

The causes above were fixed in code after these decks had been seen, so what follows is **not** a test on unseen decks and replaces nothing above. It replays the recorded Reader answers with the new checks (no model call; the Auditor and Skeptic are not measured): wrong serious or medium findings go from 12 to 0, real ones found by hand from 4 to 5 (by the script, 7 to 5, because two credits for unrelated findings are gone). Rule 2 of the pre-registration is about the figures above, which stay as they came out.
