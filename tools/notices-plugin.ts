import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

/** The file the site links to. */
export const NOTICES_FILE = 'third-party-licences.txt';

/** Shipped as a file of its own (`?url`), so it is not among the bundled modules. */
const ALWAYS = ['pdfjs-dist'];

const packageOf = (id: string) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(id.replaceAll('\\', '/'))?.[1];

/** Writes the licences of every package that ends up in the built site. */
export function noticesPlugin(root: string): Plugin {
  return {
    name: 'backsolve-third-party-notices',
    apply: 'build',
    generateBundle(_options, bundle) {
      const names = new Set(ALWAYS);
      for (const out of Object.values(bundle)) {
        if (out.type !== 'chunk') continue;
        for (const id of out.moduleIds) {
          const name = packageOf(id);
          if (name) names.add(name);
        }
      }
      const entries = [...names].sort().map((name) => {
        const dir = join(root, 'node_modules', name);
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string; license?: string; author?: string | { name?: string } };
        const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
        const texts = readdirSync(dir)
          .filter((f) => /^(?:licen[sc]e|notice|copying|copyrightnotice)/i.test(f))
          .sort()
          .map((f) => readFileSync(join(dir, f), 'utf8').trim());
        const body = texts.length ? texts.join('\n\n') : `${author ? `Copyright ${author}. ` : ''}Licensed under ${pkg.license}; the text of the Apache License 2.0 is at the end of this file.`;
        return `${name} ${pkg.version} (${pkg.license ?? 'see below'})\n${'-'.repeat(40)}\n${body}`;
      });
      const apache = join(root, 'node_modules', 'pdfjs-dist', 'LICENSE');
      const source = [
        'Third-party software in the built Backsolve site, with its licences.',
        ...entries,
        ...(existsSync(apache) ? [`Apache License 2.0\n${'-'.repeat(40)}\n${readFileSync(apache, 'utf8').trim()}`] : []),
      ].join(`\n\n${'='.repeat(72)}\n\n`);
      this.emitFile({ type: 'asset', fileName: NOTICES_FILE, source: `${source}\n` });
    },
  };
}
