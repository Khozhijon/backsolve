# Credits and third-party disclosure

Lead developer: Khozhijon. I led the project from idea to submission and directed an AI pair-programmer (Claude Code) that helped write the code, which I reviewed and tested.

## Libraries (filled in as they are added)

| Package | Use | Licence |
|---|---|---|
| Preact | UI | MIT |
| Vite, @preact/preset-vite | build | MIT |
| TypeScript | language | Apache-2.0 |
| pdf.js (pdfjs-dist) | reading PDF text and rendering pages in the browser | Apache-2.0 |
| zod | runtime schemas | MIT |
| Vitest | tests | MIT |
| ESLint, typescript-eslint | lint | MIT |

## Models and services

- Google Gemini via Firebase AI Logic (model id pinned in `src/engine/firebase.ts`, shown in every report footer).

## Data

All sample decks in `fixtures/` and `eval/` are fictional, written for this project, with their planted issues disclosed in answer keys. Any resemblance to real companies is unintended.
