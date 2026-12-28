import { canonicalJson } from '../engine/request-key';
import type { RunResult } from '../orchestrator/runner';
import type { PipelineOptions, Report } from '../pipeline/pipeline';

/**
 * Report cache. Opening the same deck again with the same engine, model,
 * pipeline version and options shows the stored report instead of spending
 * free-tier quota a second time. Stored in the browser only (IndexedDB);
 * nothing leaves the device. The key has no deck text in it, only the hash.
 */

export const CACHE_MAX_ENTRIES = 20;

export interface CacheKeyParts {
  sha256: string;
  engine: string;
  model: string;
  pipelineVersion: string;
  opts: PipelineOptions;
}

export interface CachedAudit {
  key: string;
  savedAt: number;
  deckName: string;
  report: Report;
  run: RunResult;
}

/** Minimal async key-value store: IndexedDB in the browser, a Map in tests. */
export interface KvStore<V> {
  get(key: string): Promise<V | undefined>;
  put(key: string, value: V): Promise<void>;
  delete(key: string): Promise<void>;
  values(): Promise<V[]>;
}

export function cacheKey(p: CacheKeyParts): string {
  // Page images are derived from the deck, so they never change the key.
  const { images: _images, ...opts } = p.opts;
  void _images;
  return `${p.sha256}|${p.engine}|${p.model}|${p.pipelineVersion}|${canonicalJson(opts)}`;
}

/** True when part of the deck was never looked at: such a report is shown, but not served again from the cache. */
export function partlyRead(r: Pick<Report, 'unreadPages' | 'notChecked'>): boolean {
  return (r.unreadPages?.length ?? 0) > 0 || (r.notChecked ?? []).some((n) => /could not be read|did not finish|cannot vouch/i.test(n));
}

export class ReportCache {
  constructor(
    private readonly store: KvStore<CachedAudit>,
    private readonly now: () => number = () => Date.now(),
    private readonly maxEntries = CACHE_MAX_ENTRIES,
  ) {}

  async get(parts: CacheKeyParts): Promise<CachedAudit | undefined> {
    try {
      const hit = await this.store.get(cacheKey(parts));
      // Entries stored before partial reads were kept out are skipped too.
      return hit && !partlyRead(hit.report) ? hit : undefined;
    } catch {
      return undefined; // A broken cache must never block an audit.
    }
  }

  /** Stores only finished runs that read the whole deck: a partial or cancelled report is not reused. */
  async put(parts: CacheKeyParts, report: Report, run: RunResult): Promise<boolean> {
    if (run.status !== 'done' || partlyRead(report)) return false;
    const key = cacheKey(parts);
    try {
      await this.store.put(key, { key, savedAt: this.now(), deckName: report.deck.name, report, run });
      const all = await this.store.values();
      if (all.length > this.maxEntries) {
        const old = all.sort((a, b) => a.savedAt - b.savedAt).slice(0, all.length - this.maxEntries);
        await Promise.all(old.map((e) => this.store.delete(e.key)));
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Newest first, for a "recent audits" list. */
  async recent(): Promise<CachedAudit[]> {
    try {
      return (await this.store.values()).sort((a, b) => b.savedAt - a.savedAt);
    } catch {
      return [];
    }
  }

  async clear(): Promise<void> {
    const all = await this.store.values();
    await Promise.all(all.map((e) => this.store.delete(e.key)));
  }
}

export class MemoryStore<V> implements KvStore<V> {
  private readonly map = new Map<string, V>();
  async get(key: string) {
    const v = this.map.get(key);
    return v === undefined ? undefined : structuredClone(v);
  }
  async put(key: string, value: V) {
    this.map.set(key, structuredClone(value));
  }
  async delete(key: string) {
    this.map.delete(key);
  }
  async values() {
    return [...this.map.values()].map((v) => structuredClone(v));
  }
}

const DB_NAME = 'backsolve';
const STORE = 'audits';

/** IndexedDB store (browser). Falls back to memory when IndexedDB is unavailable (private mode). */
export class IdbStore<V> implements KvStore<V> {
  private db: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    });
    return this.db;
  }

  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
    });
  }

  get(key: string) {
    return this.tx<V | undefined>('readonly', (s) => s.get(key) as IDBRequest<V | undefined>);
  }
  async put(key: string, value: V) {
    await this.tx('readwrite', (s) => s.put(value, key));
  }
  async delete(key: string) {
    await this.tx('readwrite', (s) => s.delete(key));
  }
  values() {
    return this.tx<V[]>('readonly', (s) => s.getAll() as IDBRequest<V[]>);
  }
}

export function browserCache(): ReportCache {
  const store: KvStore<CachedAudit> = typeof indexedDB === 'undefined' ? new MemoryStore() : new IdbStore();
  return new ReportCache(store);
}
