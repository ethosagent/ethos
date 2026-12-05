import { describe, expect, it } from 'vitest';
import type { AnalysisAlertRow } from '../analyze';
import { canonicalJson } from '../fingerprint';
import {
  ALERT_MESSAGE_MAX_CHARS,
  alertChangedFields,
  capChannelText,
  renderAlertMessage,
  renderCleanSummary,
  renderRunNotice,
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
      shared: { tasks: 40, before: 0.63, now: 0.51 },
    }),
    createdAt: 1,
    ...over,
  };
}

const REF = '~/.ethos/cron/output/eval-nightly/';

describe('renderAlertMessage', () => {
  it('renders one block per alert: shared-task rates, delta + CI, changed and top categories', () => {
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
      reportRef: REF,
    });
    expect(text).toBe(
      [
        'eval-nightly: 2 regression alerts (run run-1)',
        '',
        'engineer (hard): 63.0% → 51.0% on 40 shared tasks',
        '  Δ −12.0 pts, 95% CI [−18.0, −6.0]',
        '  changed: model (m-old → m-new)',
        '  moved most: refactor -20.0 pts (5 tasks), bugfix -10.0 pts (4 tasks), docs -5.0 pts (2 tasks)',
        '',
        // A row written before U7 has no shared-task rates.
        'reviewer (soft)',
        '  Δ −4.0 pts, 95% CI [−7.0, −1.0]',
        '',
        `Full report: ${REF}`,
      ].join('\n'),
    );
  });

  it('shows pass rates that subtract to the delta (U7)', () => {
    const before = 0.6312;
    const now = 0.5258;
    const delta = now - before;
    const text = renderAlertMessage({
      job: 'eval-weekly',
      summary: summary(),
      alerts: [
        alert({
          delta,
          ciLow: -0.141,
          ciHigh: -0.068,
          changedJson: canonicalJson({
            changed: [],
            from: {},
            to: {},
            categories: [],
            shared: { tasks: 40, before, now },
          }),
        }),
      ],
      reportRef: REF,
    });
    const rates = /: ([\d.]+)% → ([\d.]+)% on 40 shared tasks/.exec(text);
    const shownDelta = /Δ −([\d.]+) pts/.exec(text);
    expect(rates).not.toBeNull();
    expect(shownDelta).not.toBeNull();
    const diff = Number(rates?.[2]) - Number(rates?.[1]);
    expect(Math.abs(diff - -Number(shownDelta?.[1]))).toBeLessThanOrEqual(0.1 + 1e-9);
    expect(text).toContain('63.1% → 52.6% on 40 shared tasks');
    expect(text).toContain('Δ −10.5 pts, 95% CI [−14.1, −6.8]');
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
      'a suite over the infra threshold names its rate (U6)',
      summary({
        status: 'invalid',
        infraErrorRate: 0.06,
        perSuite: [
          score({ status: 'invalid', infraErrorRate: 0.12, coverage: 1 }),
          score({ suiteId: 'reviewer' }),
        ],
      }),
      'eval-nightly: engineer invalid — infra 12% (check Docker)',
    ],
    [
      'a budget-stopped suite under 80% coverage says budget stop (U6, U9)',
      summary({
        status: 'invalid',
        stopReason: 'budget_stopped',
        perSuite: [
          score({ suiteId: 'researcher', status: 'invalid', infraErrorRate: 0, coverage: 0.64 }),
        ],
      }),
      'eval-nightly: researcher budget stop — 64% of planned attempts ran',
    ],
    [
      'low coverage without a budget stop says low coverage (U9)',
      summary({
        status: 'invalid',
        perSuite: [
          score({ suiteId: 'researcher', status: 'invalid', infraErrorRate: 0, coverage: 0.64 }),
        ],
      }),
      'eval-nightly: researcher low coverage — 64% of planned attempts ran',
    ],
    [
      'two suites, two causes: one line each',
      summary({
        status: 'invalid',
        stopReason: 'budget_stopped',
        perSuite: [
          score({ status: 'invalid', infraErrorRate: 0.125, coverage: 1 }),
          score({ suiteId: 'researcher', status: 'invalid', infraErrorRate: 0, coverage: 0.5 }),
        ],
      }),
      'eval-nightly: engineer invalid — infra 12.5% (check Docker)\n' +
        'eval-nightly: researcher budget stop — 50% of planned attempts ran',
    ],
    [
      'an old row without the numbers falls back to the run-level line (infra)',
      summary({
        status: 'invalid',
        infraErrorRate: 0.12,
        perSuite: [score({ status: 'invalid' })],
      }),
      'eval-nightly invalid: infra errors 12.0% — check Docker (invalid suites: engineer)',
    ],
    [
      'an old row without the numbers falls back (coverage)',
      summary({ status: 'invalid', infraErrorRate: 0, perSuite: [score({ status: 'invalid' })] }),
      'eval-nightly invalid: under 80% of planned attempts — check the budget (invalid suites: engineer)',
    ],
    [
      'an old row, valid run, one invalid suite',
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

  it('compared: false says scored, not clean, and keeps pass@1 and the CI', () => {
    expect(renderCleanSummary('eval-public', summary(), { compared: false })).toBe(
      [
        'eval-public scored (run run-1): not compared, monthly runs never alert',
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

  it('reads `changed` from a row without categories, from or to (the CLI trend did)', () => {
    expect(alertChangedFields(alert({ changedJson: '{"changed":["model","provider"]}' }))).toEqual([
      'model',
      'provider',
    ]);
    expect(alertChangedFields(alert({ changedJson: '{"changed":"model"}' }))).toEqual([]);
  });
});

describe('capChannelText', () => {
  it('leaves short text alone and cuts long text to the cap', () => {
    expect(capChannelText('hi')).toBe('hi');
    const long = capChannelText('x'.repeat(10_000));
    expect(long.length).toBeLessThanOrEqual(ALERT_MESSAGE_MAX_CHARS);
    expect(long.endsWith('… truncated')).toBe(true);
  });
});
