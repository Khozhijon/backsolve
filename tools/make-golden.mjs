// Turns one eval run of a sample deck into fixtures/golden/<deck>.json (the recording the app replays).
// Usage: node tools/make-golden.mjs <run label> <deck slug> [set=dev] [model]
// Needs eval/results/<set>/<run>/<deck>.recording.jsonl. The model and pipeline version come from <deck>.full.json
// (made by the ?eval runner). A sample audited in the app itself (fixtures/versions) has none: name the pinned model.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [run, deck, set = 'dev', model] = process.argv.slice(2);
if (!run || !deck) {
  console.error('usage: node tools/make-golden.mjs <run label> <deck slug> [set]');
  process.exit(2);
}
if (set !== 'dev') {
  console.error('golden recordings are for the bundled dev sample decks only');
  process.exit(2);
}
const dir = resolve(import.meta.dirname, '..', 'eval/results', set, run);
const recPath = resolve(dir, `${deck}.recording.jsonl`);
const fullPath = resolve(dir, `${deck}.full.json`);
if (!existsSync(recPath) || (!existsSync(fullPath) && !model)) {
  console.error(`missing ${recPath} or ${fullPath}`);
  process.exit(1);
}
const version = () => /PIPELINE_VERSION = '([^']+)'/.exec(readFileSync(resolve(import.meta.dirname, '..', 'src/version.ts'), 'utf8'))[1];
const full = existsSync(fullPath) ? JSON.parse(readFileSync(fullPath, 'utf8')) : { engine: 'firebase', model, pipelineVersion: version() };
if (full.engine === 'mock') {
  console.error('that run used a mock engine, not a model; refusing to make a golden recording from it');
  process.exit(1);
}
const recording = {};
for (const line of readFileSync(recPath, 'utf8').split('\n').filter(Boolean)) {
  const { key, response } = JSON.parse(line);
  recording[key] = response;
}
const out = { deck, model: full.model, pipelineVersion: full.pipelineVersion, recordedAt: new Date().toISOString(), recording };
const outDir = resolve(import.meta.dirname, '..', 'fixtures/golden');
mkdirSync(outDir, { recursive: true });
writeFileSync(resolve(outDir, `${deck}.json`), JSON.stringify(out, null, 1));
console.log(`fixtures/golden/${deck}.json: ${Object.keys(recording).length} answers, model ${out.model}, pipeline ${out.pipelineVersion}`);
