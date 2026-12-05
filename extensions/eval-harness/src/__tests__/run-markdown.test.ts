import { describe, expect, it } from 'vitest';
import type { AnalysisAlertRow } from '../analyze';
import { canonicalJson } from '../fingerprint';
import { renderRunMarkdown } from '../report';
import type { RunSummary } from '../run-spec';
import type { SuiteScore } from '../score';

// `renderRunMarkdown` — the text a scheduled eval run writes as its cron output
// (plan 02 F2) and `ethos eval` reuses (R21). Pure: summary + alerts in, text out.

function score(over: Partial<SuiteScore> = {}): SuiteScore {
  return {
    suiteId: 'engineer',
    split: 'all',
    fingerprintKey: 'fp',
    status: 'valid',
    tasks: 20,
    attempts: 40,
    pass1: 0.725,
    ci95: [0.65, 0.8],
    costMedianUsd: 0.02,
    costPerPassUsd: 0.05,
    latencyP50Ms: 1000,
    latencyP90Ms: 2000,
    tokensMedian: 500,
    flakyTasks: 1,
    flakyTaskIds: ['engineer/t-3'],
    ...over,
  };
}

const SUMMARY: RunSummary = {
  runId: 'run-1',
  status: 'completed',
  fingerprintKey: 'k',
  perSuite: [score(), score({ suiteId: 'reviewer', pass1: 0.5, ci95: [0.4, 0.6], flakyTasks: 0 })],
  spentUsd: 1.234,
  infraErrorRate: 0.0125,
};

const HARD: AnalysisAlertRow = {
  alertId: 'run-1--engineer',
  runId: 'run-1',
  baselineRunId: 'run-0',
  suiteId: 'engineer',
  severity: 'hard',
  delta: -0.12,
  ciLow: -0.18,
  ciHigh: -0.06,
  changedJson: canonicalJson({
    changed: ['model'],
    from: { model: 'm-old' },
    to: { model: 'm-new' },
    categories: [
      { category: 'refactor', tasks: 5, delta: -0.2 },
      { category: 'bugfix', tasks: 4, delta: -0.1 },
    ],
  }),
  createdAt: 1,
};

describe('renderRunMarkdown', () => {
  it('renders a clean run: run totals, one row per suite, and no alert', () => {
    const md = renderRunMarkdown(SUMMARY, []);
    expect(md).toContain('run-1');
    expect(md).toContain('completed');
    expect(md).toContain('$1.23');
    expect(md).toContain('1.3%');
    expect(md).toContain('| engineer | all | 72.5% | 65.0–80.0% | 40 / 20 | 1 | valid |');
    expect(md).toContain('| reviewer | all | 50.0% | 40.0–60.0% | 40 / 20 | 0 | valid |');
    expect(md).toContain('No regression alert.');
    expect(md).not.toContain('HARD');
  });

  it('renders a hard alert with its delta, CI, changed fields and moved categories', () => {
    const md = renderRunMarkdown(SUMMARY, [HARD]);
    expect(md).toContain('**HARD** engineer: -12.0 pts (95% CI -18.0 to -6.0) vs run-0');
    expect(md).toContain('changed: model (m-old → m-new)');
    expect(md).toContain('moved most: refactor -20.0 pts (5 tasks), bugfix -10.0 pts (4 tasks)');
    expect(md).not.toContain('No regression alert.');
  });

  it('still renders an alert whose details do not parse', () => {
    const md = renderRunMarkdown(SUMMARY, [{ ...HARD, severity: 'soft', changedJson: 'nope' }]);
    expect(md).toContain('**SOFT** engineer: -12.0 pts');
    expect(md).toContain('details unreadable');
  });

  it('renders an empty CI as n/a', () => {
    const md = renderRunMarkdown(
      { ...SUMMARY, perSuite: [score({ pass1: Number.NaN, ci95: [Number.NaN, Number.NaN] })] },
      [],
    );
    expect(md).toContain('| engineer | all | n/a | n/a |');
  });
});
