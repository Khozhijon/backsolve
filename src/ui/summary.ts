import { OUTCOME_WORDS } from '../agents/investor';
import type { Report } from '../pipeline/pipeline';
import type { Finding, Severity } from '../schema/finding';
import { fmtPages, neededText, plural } from './format';

/** Plain words for the severity levels, shown to people instead of high/medium/low. */
export const SEVERITY_WORD: Record<Severity, string> = { high: 'Serious', medium: 'Check', low: 'Minor' };

export interface Verdict {
  /** bad: serious problems; warn: smaller ones only; ok: no problem found in what was read; unknown: not enough was checked to say. */
  tone: 'bad' | 'warn' | 'ok' | 'unknown';
  title: string;
  detail: string;
}

/** The one-line answer at the top of a report. It never says "no problems" unless the pipeline marked the report clean. */
export function verdictOf(report: Pick<Report, 'counts' | 'coverage' | 'clean'>): Verdict {
  const { high, medium, low } = report.counts;
  const read = `Backsolve read ${report.coverage.read} of ${report.coverage.total} numbers on the slides.`;
  if (high > 0) {
    return {
      tone: 'bad',
      title: `${plural(high, 'serious problem')} in this deck`,
      detail: `${medium + low > 0 ? `Plus ${plural(medium + low, 'smaller point')}. ` : ''}${read}`,
    };
  }
  if (medium + low > 0) {
    return { tone: 'warn', title: `${plural(medium + low, 'point')} to check before you send it`, detail: `No serious math problems. ${read}` };
  }
  if (report.clean) {
    return { tone: 'ok', title: 'No math problems found', detail: `${read} The checks that could run on them passed. This is not a verdict on the business.` };
  }
  return { tone: 'unknown', title: 'Not enough was checked to say', detail: `${read} See what was not checked below.` };
}

export type Audience = 'investor' | 'founder';

/** Where a finding comes from, in words a reader can weigh. */
export function originText(f: Pick<Finding, 'origin' | 'grounded' | 'tool'>): string {
  if (f.origin === 'rules' || f.origin === 'consistency') return f.grounded ? 'Code redid this sum from words quoted off the slides. It cannot know whether two figures were meant to share a date or a scope.' : 'Computed by code from numbers the model read off a slide picture; check them by eye.';
  if (f.origin === 'hidden_text') return 'Found by the hidden-text check.';
  if (f.grounded) return 'Model-found, recomputed by code from quoted numbers.';
  return f.tool ? 'Model-found; a calculator ran, but not only on numbers quoted from the slides.' : 'Model judgement; no calculator proves it.';
}

/** The questions (investor) or fixes (founder) as a numbered list, ready to paste. */
export function questionList(report: Pick<Report, 'questions'>, audience: Audience): string {
  return report.questions.map((q, i) => `${i + 1}. ${audience === 'investor' ? q.question : q.fix}`).join('\n');
}

/** The whole report as Markdown: something a founder can keep or send. */
export function reportMarkdown(
  report: Report,
  audience: Audience,
  aside: { title: string; reason: string }[] = [],
  rehearsed: { title: string; verdict?: string; turn: { answer: string; reply: string; outcome: keyof typeof OUTCOME_WORDS } }[] = [],
): string {
  const v = verdictOf(report);
  const out = [`# Backsolve report: ${report.deck.name}`, '', `**${v.title}.** ${v.detail}`, ''];
  for (const f of report.findings) {
    out.push(`## ${f.id}. ${f.title}`, '', `${SEVERITY_WORD[f.severity]} · ${fmtPages(f.pages)} · ${originText(f)}`, '', f.explanation, '');
    if (f.needed?.length) out.push(`**What would have to be true:** ${f.needed.map(neededText).join(' ')}`, '');
    for (const q of report.questions.filter((x) => x.findingIds.includes(f.id))) {
      out.push(audience === 'investor' ? `**Investor will ask:** ${q.question}` : `**How to fix it:** ${q.fix}`, '');
    }
  }
  if (rehearsed.length > 0) out.push('## Your rehearsal', '', ...rehearsed.map((r) => `- **${r.title}** · you: “${r.turn.answer}” · ${r.verdict ?? OUTCOME_WORDS[r.turn.outcome]}: ${r.turn.reply}`), '');
  if (aside.length > 0) out.push('## Set aside by you', '', ...aside.map((a) => `- ${a.title}: ${a.reason}`), '');
  if (report.notChecked.length > 0) out.push('## Not checked', '', ...report.notChecked.map((n) => `- ${n}`), '');
  out.push('---', '', `Backsolve checks whether a deck agrees with itself, not whether its market data is true. Model: ${report.model}. Pipeline ${report.pipelineVersion}.`, '');
  return out.join('\n');
}
