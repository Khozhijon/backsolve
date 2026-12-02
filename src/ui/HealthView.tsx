import { useEffect, useState } from 'preact/hooks';
import { PIPELINE_VERSION } from '../version';
import { engineChoices } from './engines';

/**
 * `?health`: what this browser can do for Backsolve, checked locally. No network
 * calls and no deck is read, so it is safe to open on the public site when
 * something does not work for someone (the usual cause is a missing browser
 * feature, not the audit).
 */

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

async function runChecks(): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => out.push({ name, ok, detail });

  add('Pipeline version', true, PIPELINE_VERSION);
  add('Build', true, import.meta.env.DEV ? 'development' : 'production');

  try {
    const bytes = new TextEncoder().encode('backsolve');
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    add('SHA-256 (deck fingerprint)', digest.byteLength === 32, 'crypto.subtle works');
  } catch (err) {
    add('SHA-256 (deck fingerprint)', false, err instanceof Error ? err.message : String(err));
  }

  try {
    const ctx = document.createElement('canvas').getContext('2d');
    add('Canvas (slide images)', !!ctx, ctx ? '2D canvas works' : 'no 2D canvas');
  } catch (err) {
    add('Canvas (slide images)', false, err instanceof Error ? err.message : String(err));
  }

  try {
    const name = 'backsolve-health';
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB refused to open'));
      req.onsuccess = () => {
        req.result.close();
        indexedDB.deleteDatabase(name);
        resolve();
      };
    });
    add('IndexedDB (report cache)', true, 'opens and closes');
  } catch (err) {
    add('IndexedDB (report cache)', false, `${err instanceof Error ? err.message : String(err)}; audits still work, but are not cached`);
  }

  try {
    const [pdfjs, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
    add('PDF reader', typeof pdfjs.getDocument === 'function', `pdf.js ${pdfjs.version}, worker ${worker.default}`);
  } catch (err) {
    add('PDF reader', false, err instanceof Error ? err.message : String(err));
  }

  const engines = engineChoices();
  add('Model engines in this build', engines.length > 0, engines.length > 0 ? engines.map((e) => e.label).join(', ') : 'none: no audit can run yet');

  return out;
}

export function HealthView() {
  const [checks, setChecks] = useState<Check[] | undefined>();
  useEffect(() => {
    void runChecks().then(setChecks);
  }, []);

  return (
    <main class="page">
      <header class="top">
        <span class="brand">▣ Backsolve · health</span>
        <a href="./">Back to the app</a>
      </header>
      <section>
        <p class="note small">Checks run in this browser only. No deck is read and nothing is sent anywhere.</p>
        {!checks && <p class="muted">Checking…</p>}
        {checks && (
          <table class="trace">
            <thead>
              <tr>
                <th scope="col">Check</th>
                <th scope="col">Result</th>
                <th scope="col">Detail</th>
              </tr>
            </thead>
            <tbody>
              {checks.map((c) => (
                <tr key={c.name} class={c.ok ? '' : 'error'}>
                  <td>{c.name}</td>
                  <td>{c.ok ? 'OK' : 'Problem'}</td>
                  <td>{c.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
