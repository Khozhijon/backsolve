# Credits and third-party disclosure

Lead developer: Khozhijon. I led the project from idea to submission and directed an AI pair-programmer (Claude Code) that helped write the code, which I reviewed and tested.

## Libraries

| Package | Use | Licence |
|---|---|---|
| Firebase JavaScript SDK (firebase) | Firebase AI Logic and App Check | Apache-2.0 |
| Preact | UI | MIT |
| Vite, @preact/preset-vite | build | MIT |
| TypeScript | language | Apache-2.0 |
| pdf.js (pdfjs-dist) | reading PDF text and rendering pages in the browser | Apache-2.0 |
| zod | runtime schemas | MIT |
| Vitest | tests | MIT |
| ESLint, @eslint/js, typescript-eslint, globals | lint | MIT |
| @types/node | type definitions | MIT |

## Demo video

- Narration: a synthesised voice, the built-in default voice of Chatterbox (Resemble AI, MIT).
- Screen recording: Playwright (Apache-2.0) driving Google Chrome. Assembly: FFmpeg. The narration was checked with faster-whisper (MIT).
- No music.

## Models and services

- Google Gemini via Firebase AI Logic (model id pinned in `src/engine/firebase.ts`, shown in every report footer).

## Data

All sample decks in `fixtures/` and `eval/` are fictional, written for this project, with their planted issues disclosed in answer keys. Any resemblance to real companies is unintended.
