# Real public decks (run of 28 Dec 2026)

Written before the run. Three decks that the companies published themselves; the files are not in this repository.

| Deck | Source | Slides used |
|---|---|---|
| Monzo crowdfunding introduction, 2018 | monzo.com | all 12 |
| Inspirato investor presentation, June 2021 | investor site of Thayer Ventures | 30 of 49: 8-10, 12, 13, 16-21, 24-28, 30, 34-44, 46, 47 |
| FiscalNote management presentation, December 2021 | fiscalnote.com | 30 of 58: 5, 10, 11, 13, 14, 16, 18, 19, 21, 23, 24, 26, 28-31, 36-39, 41-48, 52, 53 |

The app reads at most 30 slides, so the two long decks were cut to the slides that carry numbers. Disclaimers, dividers, slides about people and risk factors were left out.

- Pipeline 0.4.3 (commit d942c7f), model `gemini-3.5-flash-lite`, configurations `full` and `one_prompt`, one run each.
- There is no answer key. Every finding of both sides is read by hand against the slide and marked right, wrong or unclear. The reader is the developer's AI assistant, not an independent person.
- Unseen by the 0.4.3 fix: nobody had run either side on these decks before.

## Result of the first run

Every finding read against the slide text. Nothing is rounded in our favour.

| | Full pipeline 0.4.3 | One prompt |
|---|---|---|
| Serious findings, right / wrong | 0 / 1 | 0 / 3 |
| Medium findings, right / wrong | 0 / 10 | 0 / 1 |
| Low | 0 | 1 (a rounding note the slide already footnotes) |
| Model calls | 35 | 3 |

**Neither side found a real error, and both raised false alarms. The pipeline raised more of them (11 against 4), the single prompt more serious ones (3 against 1).**

Causes of the pipeline's false alarms:

- a table headed "$ in thousands" read without the thousands, then compared with "$366mm" (a "1,645× hockey stick");
- a stated growth rate for 2012–2019 checked against the values of 2018 and 2019; a subscriber growth rate checked against revenue;
- an acquisition's added revenue taken as the start of the company's revenue series;
- growth rates, targets and counts of different things or different years reported as slides that disagree;
- an old crowdfunding pledge and a new funding round read as two statements of one raise.

## After the result: version 0.4.4

The causes above were then fixed in code, so what follows is **not** a test on unseen decks. Replaying the recorded answers with the new checks (no model call; the Skeptic is not run), the 11 false alarms are gone and the three decks show no serious or medium finding at all. That is silence, not a proof the checks now work on a deck they have not seen.
