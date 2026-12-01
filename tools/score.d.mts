// Types for tools/score.mjs (kept as plain JS so it runs with `node` alone).
export interface DeckScore {
  deck: string;
  planted: number;
  found: number;
  foundMediumHigh: number;
  missed: string[];
  clean: number;
  cleanFlagged: string[];
  unmatchedMediumHigh: string[];
  unmatchedLow: string[];
  hiddenTextCaught: boolean | null;
  findings: number;
  rejectedQuotes: number;
  cost: { calls: number; tokens: number; seconds: number; retries: number };
  pipelineVersion: string;
  model: string;
}
export const FAMILY: Record<string, string>;
export function scoreDeck(key: unknown, exported: { report: unknown; trace?: unknown; config?: string }): DeckScore;
export function summarise(rows: DeckScore[]): {
  decks: number;
  planted: number;
  found: number;
  recall: number | null;
  recallMediumHigh: number | null;
  cleanItems: number;
  cleanFlagged: number;
  unmatchedMediumHigh: number;
  hiddenTextCaught: boolean;
  calls: number;
  tokens: number;
  seconds: number;
};
