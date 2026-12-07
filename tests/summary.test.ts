import { describe, expect, it } from 'vitest';
import type { Report } from '../src/pipeline/pipeline';
import { originText, questionList, reportMarkdown, verdictOf } from '../src/ui/summary';

const base: Report = {
  deck: { name: 'demo.pdf', pages: 3, sha256: 'x' },
  engine: 'scripted',
  model: 'm',
  pipelineVersion: '0.0.0',
  findings: [],
  questions: [],
  coverage: { read: 4, total: 5 } as Report['coverage'],
  claims: [],
  rejected: [],
  passed: [],
  unreadPages: [],
  notChecked: [],
  counts: { high: 0, medium: 0, low: 0 },
  clean: false,
};

describe('verdictOf', () => {
  it('leads with the serious problems', () => {
    const v = verdictOf({ ...base, counts: { high: 2, medium: 1, low: 1 } });
    expect(v.tone).toBe('bad');
    expect(v.title).toBe('2 serious problems in this deck');
    expect(v.detail).toContain('Plus 2 smaller points.');
  });

  it('says the numbers add up only when the report is clean', () => {
    expect(verdictOf({ ...base, clean: true }).tone).toBe('ok');
    expect(verdictOf(base).tone).toBe('unknown');
  });

  it('keeps smaller points apart from serious ones', () => {
    expect(verdictOf({ ...base, counts: { high: 0, medium: 1, low: 0 } }).title).toBe('1 point to check before you send it');
  });
});

describe('report text', () => {
  const report: Report = {
    ...base,
    counts: { high: 1, medium: 0, low: 0 },
    findings: [{ id: 'F1', category: 'runway', severity: 'high', origin: 'rules', verdict: 'inconsistent', title: 'Runway', explanation: 'Why.', claimIds: [], pages: [2], working: [], implied: [], grounded: true }],
    questions: [{ id: 'Q1', findingIds: ['F1'], question: 'How long?', fix: 'Say 9 months.' } as Report['questions'][number]],
    notChecked: ['Slide 3'],
  };

  it('gives investors questions and founders fixes', () => {
    expect(questionList(report, 'investor')).toBe('1. How long?');
    expect(questionList(report, 'founder')).toBe('1. Say 9 months.');
    expect(reportMarkdown(report, 'founder')).toContain('**How to fix it:** Say 9 months.');
  });

  it('keeps what was not checked and where a finding comes from', () => {
    const md = reportMarkdown(report, 'investor');
    expect(md).toContain('## Not checked');
    expect(md).toContain('Code redid this sum from words quoted off the slides.');
    expect(originText({ origin: 'auditor', grounded: false })).toContain('Model judgement');
  });
});
