import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

/** Deck sets the eval page can run, by name → folder of <slug>/deck.pdf. */
export const EVAL_SETS: Record<string, string> = {
  dev: 'fixtures/decks',
  heldout: 'eval/heldout',
  fresh: 'eval/fresh',
  // Real public decks, kept outside the repository: they belong to their companies.
  real: '../real-decks',
};

/** One exported audit is a few hundred KB; anything far bigger is a mistake. */
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SAFE_FILE = /^[a-z0-9][a-z0-9._-]{0,120}\.json$/;

function send(res: ServerResponse, code: number, body: object) {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

/** Deck ids (folder names) of a set. Ids only: the eval tooling never prints deck content. */
export function deckSlugs(root: string, set: string): string[] {
  const dir = EVAL_SETS[set];
  if (!dir) return [];
  const abs = resolve(root, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((s) => SAFE_ID.test(s) && existsSync(resolve(abs, s, 'deck.pdf')))
    .sort();
}

/**
 * Dev server only (`apply: 'serve'`), for the eval page (`?eval`):
 * - GET  /__eval/decks?set=dev          → { slugs } (ids only)
 * - GET  /__eval/deck?set=dev&slug=x    → that deck's PDF bytes
 * - POST /__eval/save?set=&run=&file=   → writes eval/results/<set>/<run>/<file>
 * - GET  /__eval/saved?set=&run=        → { files } already saved for that run (resume across days)
 * - POST /__eval/record?set=&run=&slug= → appends one {key, response} line to <slug>.recording.jsonl
 * - GET  /__eval/recording?set=&run=&slug= → { entries } of that file (every live answer, kept so a quota stop loses nothing)
 *   With `&config=one_prompt`, record and recording use <slug>.one_prompt.recording.jsonl, the baseline's own file.
 * Saving never overwrites: a second run gets a new run label and both are
 * published (eval/PREREGISTRATION.md, rule 3).
 */
export function evalSavePlugin(root: string): Plugin {
  return {
    name: 'backsolve-eval',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__eval', (req, res) => {
        const url = new URL(req.url ?? '', 'http://localhost');
        const q = (k: string) => url.searchParams.get(k) ?? '';
        const set = q('set');
        if (!(set in EVAL_SETS)) return send(res, 400, { error: 'unknown set' });

        if (req.method === 'GET' && url.pathname === '/decks') return send(res, 200, { set, slugs: deckSlugs(root, set) });

        if (req.method === 'GET' && url.pathname === '/deck') {
          const slug = q('slug');
          if (!deckSlugs(root, set).includes(slug)) return send(res, 404, { error: 'no such deck' });
          res.statusCode = 200;
          res.setHeader('content-type', 'application/pdf');
          return res.end(readFileSync(resolve(root, EVAL_SETS[set]!, slug, 'deck.pdf')));
        }

        if (url.pathname === '/saved' || url.pathname === '/recording' || url.pathname === '/record') {
          const run = q('run');
          const slug = q('slug');
          if (!SAFE_ID.test(run)) return send(res, 400, { error: 'bad run name' });
          const dir = resolve(root, 'eval/results', set, run);
          if (req.method === 'GET' && url.pathname === '/saved') {
            return send(res, 200, { files: existsSync(dir) ? readdirSync(dir).filter((f) => SAFE_FILE.test(f)) : [] });
          }
          if (!SAFE_ID.test(slug)) return send(res, 400, { error: 'bad deck id' });
          const config = q('config');
          if (config && config !== 'one_prompt') return send(res, 400, { error: 'unknown config' });
          const path = resolve(dir, `${slug}${config ? `.${config}` : ''}.recording.jsonl`);
          if (req.method === 'GET' && url.pathname === '/recording') {
            const entries = existsSync(path)
              ? readFileSync(path, 'utf8')
                  .split('\n')
                  .filter(Boolean)
                  .map((l) => JSON.parse(l) as unknown)
              : [];
            return send(res, 200, { entries });
          }
          if (req.method === 'POST' && url.pathname === '/record') {
            const chunks: Buffer[] = [];
            let size = 0;
            req.on('data', (c: Buffer) => {
              size += c.length;
              if (size > MAX_BODY_BYTES) req.destroy();
              else chunks.push(c);
            });
            req.on('end', () => {
              let entry: { key?: unknown; response?: unknown };
              try {
                entry = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              } catch {
                return send(res, 400, { error: 'body is not JSON' });
              }
              if (typeof entry.key !== 'string' || !entry.response) return send(res, 400, { error: 'expected {key, response}' });
              mkdirSync(dir, { recursive: true });
              appendFileSync(path, `${JSON.stringify({ key: entry.key, response: entry.response })}\n`);
              send(res, 200, { recorded: true });
            });
            return;
          }
        }

        if (req.method === 'POST' && url.pathname === '/save') {
          const run = q('run');
          const file = q('file');
          if (!SAFE_ID.test(run) || !SAFE_FILE.test(file)) return send(res, 400, { error: 'bad run or file name' });
          const chunks: Buffer[] = [];
          let size = 0;
          req.on('data', (c: Buffer) => {
            size += c.length;
            if (size > MAX_BODY_BYTES) req.destroy();
            else chunks.push(c);
          });
          req.on('end', () => {
            let body: { report?: unknown; trace?: unknown; config?: unknown };
            try {
              body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              return send(res, 400, { error: 'body is not JSON' });
            }
            if (!body.report || !body.trace || typeof body.config !== 'string') return send(res, 400, { error: 'expected {report, trace, config}' });
            const dir = resolve(root, 'eval/results', set, run);
            const path = resolve(dir, file);
            if (existsSync(path)) return send(res, 409, { error: `${set}/${run}/${file} already exists; results are never overwritten` });
            mkdirSync(dir, { recursive: true });
            writeFileSync(path, JSON.stringify(body, null, 1));
            send(res, 200, { saved: `eval/results/${set}/${run}/${file}` });
          });
          return;
        }
        send(res, 405, { error: 'unsupported request' });
      });
    },
  };
}
