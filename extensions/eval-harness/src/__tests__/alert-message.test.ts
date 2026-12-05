import { describe, expect, it } from 'vitest';
import type { AnalysisAlertRow } from '../analyze';
import { canonicalJson } from '../fingerprint';
import {
  ALERT_MESSAGE_MAX_CHARS,
  alertChangedFields,
  renderAlertMessage,
  renderCleanSummary,
  renderRunNotice,
  suitePass1FromSummaryJson,
} from '../report';
import type { RunSummary } from '../run-spec';
import type { SuiteScore } from '../score';

// The short channel texts of a scheduled eval run (plan 02 F3, U1–U3). The full
// markdown report stays the persisted cron output; these are what a chat gets.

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
    ...over,
  };
}

function summary(over: Partial<RunSummary> = {}): RunSummary {
  return {
    runId: 'run-1',
    status: 'completed',
    fingerprintKey: 'k',
    perSuite: [
      score({ split: 'train', pass1: 0.9 }),
      score(),
      score({ suiteId: 'reviewer', pass1: 0.5, ci95: [0.4, 0.6] }),
    ],
    spentUsd: 1.2,
    infraErrorRate: 0.01,
    ...over,
  };
}

function alert(over: Partial<AnalysisAlertRow> = {}): AnalysisAlertRow {
  return {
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
        { category: 'docs', tasks: 2, delta: -0.05 },
        { category: 'tests', tasks: 2, delta: -0.01 },
      ],
    }),
    createdAt: 1,
    ...over,
  };
}

const REF = '~/.ethos/cron/output/eval-nightly/';

describe('renderAlertMessage', () => {
  it('renders one block per alert with now vs baseline, delta + CI, changed and top categories', () => {
    const text = renderAlertMessage({
      job: 'eval-nightly',
      summary: summary(),
      alerts: [
        alert(),
        alert({
          suiteId: 'reviewer',
          severity: 'soft',
          delta: -0.04,
          ciLow: -0.07,
          ciHigh: -0.01,
          changedJson: canonicalJson({ changed: [], from: {}, to: {}, categories: [] }),
        }),
      ],
      baselinePass1: new Map([['engineer', 0.845]]),
      reportRef: REF,
    });
    expect(text).toBe(
      [
        'eval-nightly: 2 regression alerts (run run-1)',
        '',
        'HARD engineer: pass@1 72.5% vs 84.5% baseline (run-0)',
        '  -12.0 pts (95% CI -18.0 to -6.0)',
        '  changed: model (m-old → m-new)',
        '  moved most: refactor -20.0 pts (5 tasks), bugfix -10.0 pts (4 tasks), docs -5.0 pts (2 tasks)',
        '',
        'SOFT reviewer: pass@1 50.0% vs n/a baseline (run-0)',
        '  -4.0 pts (95% CI -7.0 to -1.0)',
        '',
        `Full report: ${REF}`,
      ].join('\n'),
    );
  });

  it('says so when an alert row has unreadable details', () => {
    const text = renderAlertMessage({
      job: 'eval-weekly',
      summary: summary(),
      alerts: [alert({ changedJson: 'not json' })],
      reportRef: REF,
    });
    expect(text).toContain('eval-weekly: 1 regression alert (run run-1)');
    expect(text).toContain('  details unreadable');
  });

  it('stays under the cap and keeps the report line when there are many alerts', () => {
    const many = Array.from({ length: 200 }, (_, i) => alert({ suiteId: `suite-${i}` }));
    const text = renderAlertMessage({
      job: 'eval-weekly',
      summary: summary(),
      alerts: many,
      reportRef: REF,
    });
    expect(text.length).toBeLessThanOrEqual(ALERT_MESSAGE_MAX_CHARS);
    expect(ALERT_MESSAGE_MAX_CHARS).toBeLessThan(4096);
    expect(text).toContain('… truncated');
    expect(text.endsWith(`Full report: ${REF}`)).toBe(true);
  });
});

describe('renderRunNotice', () => {
  it.each([
    ['a clean valid run', summary(), null],
    [
      'an invalid run with high infra',
      summary({
        status: 'invalid',
        infraErrorRate: 0.12,
        perSuite: [score({ status: 'invalid' })],
      }),
      'eval-nightly invalid: infra errors 12.0% — check Docker (invalid suites: engineer)',
    ],
    [
      'a budget-stopped run under 80% coverage',
      summary({ status: 'invalid', infraErrorRate: 0, perSuite: [score({ status: 'invalid' })] }),
      'eval-nightly invalid: under 80% of planned attempts — check the budget (invalid suites: engineer)',
    ],
    [
      'a valid run with one invalid suite',
      summary({ perSuite: [score(), score({ suiteId: 'reviewer', status: 'invalid' })] }),
      'eval-nightly invalid: over 5% infra errors or under 80% coverage in a suite — see the report (invalid suites: reviewer)',
    ],
    [
      'a failed run',
      summary({ status: 'failed', perSuite: [] }),
      'eval-nightly failed: the run did not finish',
    ],
  ])('%s', (_name, s, expected) => {
    expect(renderRunNotice('eval-nightly', s)).toBe(expected);
  });

  it('is one line', () => {
    const s = summary({ status: 'invalid', infraErrorRate: 0.5 });
    expect(renderRunNotice('eval-weekly', s)).not.toContain('\n');
  });
});

describe('renderCleanSummary', () => {
  it('renders one line per suite with pass@1 and its CI', () => {
    expect(renderCleanSummary('eval-nightly', summary())).toBe(
      [
        'eval-nightly clean (run run-1): no regression',
        'engineer: pass@1 72.5% (95% CI 65.0–80.0%)',
        'reviewer: pass@1 50.0% (95% CI 40.0–60.0%)',
      ].join('\n'),
    );
  });
});

describe('alertChangedFields', () => {
  it('reads the changed fingerprint fields, [] when unreadable', () => {
    expect(alertChangedFields(alert())).toEqual(['model']);
    expect(alertChangedFields(alert({ changedJson: '{' }))).toEqual([]);
  });
});

describe('suitePass1FromSummaryJson', () => {
  it("reads a suite's combined pass@1 from a stored run summary", () => {
    expect(suitePass1FromSummaryJson(JSON.stringify(summary()), 'engineer')).toBe(0.725);
    expect(suitePass1FromSummaryJson(JSON.stringify(summary()), 'reviewer')).toBe(0.5);
  });

  it('is null for a missing suite, missing summary or bad JSON', () => {
    expect(suitePass1FromSummaryJson(JSON.stringify(summary()), 'nope')).toBeNull();
    expect(suitePass1FromSummaryJson(undefined, 'engineer')).toBeNull();
    expect(suitePass1FromSummaryJson('{', 'engineer')).toBeNull();
    expect(
      suitePass1FromSummaryJson('{"perSuite":[{"suiteId":"engineer"}]}', 'engineer'),
    ).toBeNull();
  });
});
