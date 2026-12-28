# Pre-registration: the full pipeline against one plain prompt, on new decks

Written and committed before any model saw these decks. The commit that adds this file fixes the decks, the answer keys, both prompts and the code.

## Question

Does the Backsolve pipeline find more planted number problems, with fewer false alarms, than one well-written request to the same model?

## Decks

Three fictional decks in this folder (35 slides, 19 planted issues, 35 clean items): `berthwell`, `snoutwell`, `yardlatch` (the last one is nearly clean).

They were written on 28 Dec 2026 by an AI subagent (Claude) that was given a one-line description of the tool and the list of problem categories, and was told not to read the code, other decks or anything else. The developer side did not read the decks or keys before the run. A script (`tools/check-answer-keys.mjs`) confirmed that every answer-key quote can be found in the PDFs.

This set is weaker evidence than decks written by people: the writer is an AI from the same family as the coding assistant.

## Fixed before the run

- Pipeline version 0.4.2, model `gemini-3.5-flash-lite` for both sides, no fallback model.
- Configurations: `full`, `one_prompt` (`src/pipeline/one-prompt.ts`), and the usual ablation rows replayed from the full run's answers.
- Scoring by `tools/score.mjs`, unchanged (same matching rules as the held-out run).
- Each deck is run once. A run cut short by the free quota is resumed, not restarted: recorded answers are reused.

## Rules

1. Every number is published or reported as it comes out, including if the single prompt does as well or better.
2. No change to prompts, rules or thresholds after seeing these results. Matches may be read by hand afterwards to check the script; any disagreement is reported next to the script's figure, not instead of it.
3. These decks are not the held-out set of 4 Dec and do not replace its figure.
