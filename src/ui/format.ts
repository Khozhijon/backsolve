import type { Implied } from '../tools/calculators';

/** $1.2M, $142K, $1,150 (two significant decimals at most). */
export function fmtMoney(v: number): string {
  const sign = v < 0 ? '−' : '';
  const a = Math.abs(v);
  const trim = (n: number) => String(Number(n.toFixed(n < 10 ? 2 : 1)));
  if (a >= 1e9) return `${sign}$${trim(a / 1e9)}B`;
  if (a >= 1e6) return `${sign}$${trim(a / 1e6)}M`;
  if (a >= 1e4) return `${sign}$${trim(a / 1e3)}K`;
  return `${sign}$${Math.round(a).toLocaleString('en-US')}`;
}

/** 0.257 → "25.7%". */
export function fmtRatio(v: number): string {
  return `${String(Number((v * 100).toFixed(1)))}%`;
}

export function fmtImplied(i: Pick<Implied, 'unit'>, v: number): string {
  switch (i.unit) {
    case 'money':
      return fmtMoney(v);
    case 'ratio':
      return fmtRatio(v);
    case 'months':
      return `${String(Number(v.toFixed(1)))} mo`;
    case 'multiple':
      return `${String(Number(v.toFixed(1)))}×`;
    case 'count':
      return Math.round(v).toLocaleString('en-US');
  }
}

export function fmtPages(pages: number[]): string {
  const u = [...new Set(pages)].sort((a, b) => a - b);
  if (u.length === 0) return '';
  return `${u.length === 1 ? 'p.' : 'pp.'} ${u.join(', ')}`;
}

export function fmtMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

/** plural(1, 'quote') → "1 quote"; plural(3, 'quote') → "3 quotes". */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
