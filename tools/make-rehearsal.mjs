// Turns the live answers recorded while rehearsing a sample deck in the dev server into
// fixtures/golden/rehearsal/<deck>.json, which the app replays for its suggested answers.
// Answers already in that file (same pipeline version) are kept, so one new suggestion costs only its own calls.
// Usage: node tools/make-rehearsal.mjs <run label> <deck slug>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [run, deck] = process.argv.slice(2);
if (!run || !deck) {
  console.error('usage: node tools/make-rehearsal.mjs <run label> <deck slug>');
  process.exit(2);
}
const root = resolve(import.meta.dirname, '..');
const lines = readFileSync(resolve(root, 'eval/results/dev', run, `${deck}.recording.jsonl`), 'utf8').split('\n').filter(Boolean);
const version = /PIPELINE_VERSION = '([^']+)'/.exec(readFileSync(resolve(root, 'src/version.ts'), 'utf8'))[1];
const target = resolve(root, 'fixtures/golden/rehearsal', `${deck}.json`);
const old = existsSync(target) ? JSON.parse(readFileSync(target, 'utf8')) : undefined;
const recording = old?.pipelineVersion === version ? { ...old.recording } : {};
for (const line of lines) {
  const { key, response } = JSON.parse(line);
  recording[key] = response;
}
const models = [...new Set(Object.values(recording).map((r) => r.model))];
const out = { deck, model: models.join(', '), pipelineVersion: version, recordedAt: new Date().toISOString(), recording };
mkdirSync(resolve(root, 'fixtures/golden/rehearsal'), { recursive: true });
writeFileSync(target, JSON.stringify(out, null, 1));
console.log(`fixtures/golden/rehearsal/${deck}.json: ${Object.keys(recording).length} answers, model ${out.model}`);
