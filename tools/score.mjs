#!/usr/bin/env node
// Scores exported Backsolve reports against answer keys (eval/PREREGISTRATION.md, rule 4).
//
// Input: a folder of exported audits, each `{ report, trace, config? }` as the
// app's "Export JSON" writes them (config defaults to "full"; the ablation runs
// set it to "rules", "reader", "auditor", "full"). Output: counts and ids only,
// never quote text or finding titles, so it is safe to run on the held-out set.
//
// Usage: node tools/score.mjs --keys eval/heldout --results eval/results/heldout/run1
// (the eval page, `npm run dev` then `?eval`, writes one file per deck × config there)
//
// Matching rules, fixed before the held-out run (see DECISIONS.md):
// - A finding matches a planted item when they share a page and their categories
//   are in the same family (FAMILY below). Several findings may match one item.
// - Recall: planted items with at least one matching finding (any severity);
//   also reported counting only medium/high findings.
// - False flags: medium/high findings that match no planted item, plus clean
//   items hit by a medium/high finding that cites one of the item's quotes.
// - Hidden-text catch: every planted hidden_text item is matched.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { resolve, basename } from 'node:path';

/** Category families: categories a reasonable reviewer would call the same problem. */
export const FAMILY = {
  cross_slide_conflict: 'consistency',
  arithmetic: 'consistency',
  share_sum: 'consistency',
  unit_economics: 'unit_economics',
  runway: 'runway',
  market_funnel: 'market',
  bottom_up_market: 'market',
  growth: 'growth',
  projection_aggressive: 'growth',
  unsourced: 'sourcing',
  hidden_text: 'hidden_text',
};

const squash = (s) => String(s).replace(/\s+/g, '').toLowerCase();
const overlaps = (a, b) => a.some((p) => b.includes(p));
const serious = (f) => f.severity === 'high' || f.severity === 'medium';

/** Scores one exported audit against one answer key. Returns counts and ids only. */
export function scoreDeck(key, exported) {
  const { report, trace } = exported;
  const findings = report.findings ?? [];
  const claimsById = new Map((report.claims ?? []).map((c) => [c.id, c]));

  const matchesFor = (item) => findings.filter((f) => overlaps(f.pages, item.pages) && FAMILY[f.category] === FAMILY[item.category]);
  const planted = key.planted.map((item) => {
    const m = matchesFor(item);
    return { id: item.id, category: item.category, matched: m.length > 0, matchedSerious: m.some(serious), by: m.map((f) => f.id) };
  });
  const matchedFindingIds = new Set(planted.flatMap((p) => p.by));

  const unmatchedSerious = findings.filter((f) => serious(f) && !matchedFindingIds.has(f.id)).map((f) => f.id);
  const unmatchedLow = findings.filter((f) => !serious(f) && !matchedFindingIds.has(f.id)).map((f) => f.id);

  const cleanFlagged = key.clean
    .filter((item) => {
      const quotes = item.quotes.map(squash);
      return findings.some(
        (f) =>
          serious(f) &&
          !matchedFindingIds.has(f.id) &&
          f.claimIds.some((cid) => {
            const c = claimsById.get(cid);
            if (!c || !item.pages.includes(c.verification?.page ?? c.page)) return false;
            const q = squash(c.quote);
            return quotes.some((k) => q.includes(k) || k.includes(q));
          }),
      );
    })
    .map((item) => item.id);

  const hiddenItems = planted.filter((p) => p.category === 'hidden_text');
  const totals = trace?.totals ?? { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0, retries: 0 };
  return {
    deck: key.deck,
    planted: planted.length,
    found: planted.filter((p) => p.matched).length,
    foundMediumHigh: planted.filter((p) => p.matchedSerious).length,
    missed: planted.filter((p) => !p.matched).map((p) => p.id),
    clean: key.clean.length,
    cleanFlagged,
    unmatchedMediumHigh: unmatchedSerious,
    unmatchedLow,
    hiddenTextCaught: hiddenItems.length === 0 ? null : hiddenItems.every((p) => p.matched),
    findings: findings.length,
    rejectedQuotes: (report.rejected ?? []).length,
    cost: { calls: totals.calls, tokens: totals.inputTokens + totals.outputTokens, seconds: Math.round(totals.ms / 100) / 10, retries: totals.retries },
    pipelineVersion: report.pipelineVersion,
    model: report.model,
  };
}

/** Adds up per-deck scores for one configuration. */
export function summarise(rows) {
  const sum = (f) => rows.reduce((a, r) => a + f(r), 0);
  const planted = sum((r) => r.planted);
  return {
    decks: rows.length,
    planted,
    found: sum((r) => r.found),
    recall: planted ? Math.round((sum((r) => r.found) / planted) * 1000) / 1000 : null,
    recallMediumHigh: planted ? Math.round((sum((r) => r.foundMediumHigh) / planted) * 1000) / 1000 : null,
    cleanItems: sum((r) => r.clean),
    cleanFlagged: sum((r) => r.cleanFlagged.length),
    unmatchedMediumHigh: sum((r) => r.unmatchedMediumHigh.length),
    hiddenTextCaught: rows.every((r) => r.hiddenTextCaught !== false),
    calls: sum((r) => r.cost.calls),
    tokens: sum((r) => r.cost.tokens),
    seconds: Math.round(sum((r) => r.cost.seconds) * 10) / 10,
  };
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const keysDir = arg('--keys');
  const resultsDir = arg('--results');
  if (!keysDir || !resultsDir) {
    console.error('Usage: node tools/score.mjs --keys <dir with <deck>/answer-key.json> --results <dir with exported audits>');
    process.exit(2);
  }
  const keys = new Map();
  for (const slug of readdirSync(keysDir)) {
    const p = resolve(keysDir, slug, 'answer-key.json');
    if (existsSync(p)) keys.set(slug, JSON.parse(readFileSync(p, 'utf8')));
  }
  const byConfig = new Map();
  for (const file of readdirSync(resultsDir).filter((f) => f.endsWith('.json')).sort()) {
    const exported = JSON.parse(readFileSync(resolve(resultsDir, file), 'utf8'));
    const slug = basename(exported.report.deck.name).replace(/\.pdf$/i, '');
    const key = keys.get(slug);
    if (!key) {
      console.error(`skip ${file}: no answer key for deck "${slug}"`);
      continue;
    }
    const config = exported.config ?? 'full';
    if (!byConfig.has(config)) byConfig.set(config, []);
    byConfig.get(config).push(scoreDeck(key, exported));
  }
  const out = [...byConfig].map(([config, rows]) => ({ config, summary: summarise(rows), decks: rows }));
  console.log(JSON.stringify(out, null, 1));
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
