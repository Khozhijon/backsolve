# Held-out pitch-deck test set

Written on 1 December 2026 by an AI subagent (Claude) that was told to stay blind to Backsolve's prompts, code, tests and notes. It saw only Backsolve's public description. The set is pre-registered: the answer keys were fixed before any Backsolve run on these decks.

All three companies, their people and every number are fictional. Any resemblance to a real company is accidental.

| Deck | Company | Sector | Look | Pages | Planted | Clean |
|---|---|---|---|---|---|---|
| `molarline/` | Molarline | B2B SaaS for independent dental clinics | Google Slides (simple) | 12 | 8 | 7 |
| `ferrovane/` | Ferrovane | Climate hardware: rooftop heat-pump water heating for apartment buildings | Keynote (big type, dark title slides) | 12 | 8 (incl. the one hidden-text injection) | 8 |
| `plinkery/` | Plinkery | Consumer marketplace for used musical instruments | PowerPoint (dense, tables) | 11 | 3 (near-clean deck) | 8 |

Each folder has `deck.html` (one `<section class="slide">` per 1280x720 page; print to PDF from a browser to get one slide per page) and `answer-key.json` (planted issues and clean items, with exact quotes and the correct arithmetic). Clean items include deliberate traps that look wrong but are correct.
