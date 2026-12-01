import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

/** Deck sets the eval page can run, by name → folder of <slug>/deck.pdf. */
export const EVAL_SETS: Record<string, string> = {
  dev: 'fixtures/decks',
  heldout: 'eval/heldout',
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
