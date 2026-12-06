import { describe, expect, it } from 'vitest';
import { contract } from '../router';
import {
  EvalSuiteCompareOutputSchema,
  EvalSuiteGetRunOutputSchema,
  EvalSuiteImportInputSchema,
  EvalSuiteImportOutputSchema,
  EvalSuiteListOutputSchema,
  EvalSuiteProgressOutputSchema,
  EvalSuiteRunStateOutputSchema,
  EvalSuiteStartInputSchema,
  EvalSuiteTrendInputSchema,
  EvalSuiteTrendOutputSchema,
} from '../schemas';

// plan 02 G1: the read-only `evalSuite.*` routes the Lab → Eval → Suites tab
// reads. The server side (same documents as `ethos eval trend|compare --json`)
// is pinned by apps/web-api/src/__tests__/services/eval-suite.service.test.ts.

const alert = {
  alertId: 'n1--engineer',
  runId: 'n1',
  baselineRunId: 'w1',
  severity: 'hard',
  delta: -0.2,
  ci95: [-0.3, -0.1],
  changed: ['model'],
  createdAt: 5,
};
const counts = { flaky: 1, saturated: 2, retired: 0 };

describe('evalSuite contract', () => {
  it('exposes the reads plus runState, start, progress and cancel (T9b)', () => {
    expect(Object.keys(contract.evalSuite).sort()).toEqual([
      'cancel',
      'compare',
      'getRun',
      'importPublic',
      'importState',
      'list',
      'progress',
      'runState',
      'start',
      'task',
      'tasks',
      'trend',
    ]);
  });

  it('list: a suite with and without a scheduled run', () => {
    const base = {
      suiteId: 'engineer',
      source: 'builtin',
      personality: 'engineer',
      version: '1',
      tasks: { train: 8, heldout: 2 },
      personalityInstalled: true,
      loadError: null,
      taskCounts: counts,
    };
    const latest = {
      runId: 'n1',
      trigger: 'nightly',
      startedAt: 1,
      ageMs: 10,
      pass1: 0.8,
      ci95: [0.7, 0.9],
      tasks: 10,
      flakyTasks: 0,
      alert,
    };
    const parsed = EvalSuiteListOutputSchema.safeParse({
      suites: [
        { ...base, latest },
        { ...base, suiteId: 'coach', latest: null },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it('trend: last is a bounded positive integer and optional', () => {
    expect(EvalSuiteTrendInputSchema.safeParse({ suiteId: 'engineer' }).success).toBe(true);
    expect(EvalSuiteTrendInputSchema.safeParse({ suiteId: 'engineer', last: 30 }).success).toBe(
      true,
    );
    for (const last of [0, -1, 1.5, 10_000]) {
      expect(EvalSuiteTrendInputSchema.safeParse({ suiteId: 'engineer', last }).success).toBe(
        false,
      );
    }
    expect(EvalSuiteTrendInputSchema.safeParse({ suiteId: '' }).success).toBe(false);
  });

  it('trend: runs carry the changed fields and the alert; unreadable scores are null', () => {
    const run = {
      runId: 'n2',
      trigger: 'nightly',
      startedAt: 2,
      status: 'completed',
      pass1: null,
      ci95: null,
      tasks: null,
      flakyTasks: 0,
      fingerprintKey: 'k',
      changed: ['model'],
      alert: null,
    };
    const parsed = EvalSuiteTrendOutputSchema.safeParse({
      suiteId: 'engineer',
      runs: [run, { ...run, runId: 'n1', pass1: 0.8, ci95: [0.7, 0.9], tasks: 10, alert }],
      latestAlert: alert,
      taskCounts: counts,
    });
    expect(parsed.success).toBe(true);
  });

  it('getRun: null for an unknown run or no evals.db', () => {
    expect(EvalSuiteGetRunOutputSchema.safeParse({ run: null }).success).toBe(true);
    const run = {
      runId: 'n1',
      trigger: 'nightly',
      status: 'completed',
      startedAt: 1,
      finishedAt: null,
      budgetUsd: 10,
      spentUsd: 0.5,
      plannedAttempts: 10,
      fingerprintKey: 'k',
      infraErrorRate: 0,
      perSuite: [
        {
          suiteId: 'engineer',
          split: 'all',
          status: 'valid',
          tasks: 10,
          pass1: 0.8,
          ci95: [0.7, 0.9],
          costPerPassUsd: null,
        },
      ],
      alerts: [alert],
    };
    expect(EvalSuiteGetRunOutputSchema.safeParse({ run }).success).toBe(true);
  });

  it('compare: the ethos eval compare --json document; suites null when a run is unknown', () => {
    const suite = {
      suiteId: 'engineer',
      paired: { tasks: 10, delta: -0.3, ci95: [-0.5, -0.1], before: 1, now: 0.7 },
      changed: ['model'],
    };
    expect(
      EvalSuiteCompareOutputSchema.safeParse({ runA: 'a', runB: 'b', suites: [suite] }).success,
    ).toBe(true);
    expect(
      EvalSuiteCompareOutputSchema.safeParse({ runA: 'a', runB: 'b', suites: null }).success,
    ).toBe(true);
  });
});

// T9b: the only write-ish routes. Input bounds mirror `ethos eval suite run`'s
// flag parser (`parseSuiteRunArgs`): positive integers, a positive USD budget,
// train|heldout|all, suite ids or `all` (never mixed). No keep-homes (D-g).
describe('evalSuite.start input bounds (mirror the CLI)', () => {
  const ok = (input: unknown) => EvalSuiteStartInputSchema.safeParse(input).success;

  it('takes all or a non-empty list of suite ids, and a split', () => {
    expect(ok({ suites: 'all', split: 'all' })).toBe(true);
    expect(ok({ suites: ['engineer', 'coach'], split: 'heldout' })).toBe(true);
    expect(ok({ suites: [], split: 'all' })).toBe(false);
    expect(ok({ suites: ['all'], split: 'all' })).toBe(true); // a suite literally named all is just an id
    expect(ok({ suites: ['../x'], split: 'all' })).toBe(false);
    expect(ok({ suites: 'all', split: 'test' })).toBe(false);
    expect(ok({ suites: 'all' })).toBe(false);
  });

  it('sample, attempts and concurrency are positive integers; budget a positive amount', () => {
    for (const key of ['sample', 'attempts', 'concurrency']) {
      expect(ok({ suites: 'all', split: 'all', [key]: 1 })).toBe(true);
      expect(ok({ suites: 'all', split: 'all', [key]: 0 })).toBe(false);
      expect(ok({ suites: 'all', split: 'all', [key]: 1.5 })).toBe(false);
      expect(ok({ suites: 'all', split: 'all', [key]: -2 })).toBe(false);
    }
    expect(ok({ suites: 'all', split: 'all', budgetUsd: 0.5 })).toBe(true);
    expect(ok({ suites: 'all', split: 'all', budgetUsd: 0 })).toBe(false);
    expect(ok({ suites: 'all', split: 'all', budgetUsd: Number.POSITIVE_INFINITY })).toBe(false);
  });

  it('refuses keys the UI has no control for (keepHomes, trigger, model)', () => {
    expect(ok({ suites: 'all', split: 'all', keepHomes: true })).toBe(false);
    expect(ok({ suites: 'all', split: 'all', trigger: 'nightly' })).toBe(false);
    expect(ok({ suites: 'all', split: 'all', modelOverride: 'x' })).toBe(false);
  });
});

describe('evalSuite.runState and progress', () => {
  const progress = {
    runId: 'a1',
    state: 'cancelled',
    cancelRequested: true,
    spec: {
      suites: ['engineer'],
      split: 'all',
      attempts: 1,
      budgetUsd: 3,
      concurrency: 4,
      sample: null,
    },
    plannedAttempts: 10,
    gradingAttempts: null,
    completedAttempts: 4,
    spentUsd: 0.8,
    startedAt: 1,
    finishedAt: 2,
    result: { run: null, invalid: true, comparison: [] },
    error: null,
  };

  it('runState: the CLI defaults, Docker and the active run', () => {
    expect(
      EvalSuiteRunStateOutputSchema.safeParse({
        defaults: {
          suites: ['engineer'],
          split: 'all',
          attempts: 1,
          budgetUsd: 3,
          concurrency: 4,
          maxConcurrency: 16,
          sampleSeed: 'ethos-eval-cli-v1',
        },
        docker: { available: false, cause: 'Docker is not available', action: 'Start Docker.' },
        active: null,
      }).success,
    ).toBe(true);
  });

  it('progress: gradingAttempts is additive, so a progress without it still parses', () => {
    const { gradingAttempts: _g, ...older } = progress;
    expect(EvalSuiteProgressOutputSchema.safeParse({ progress: older }).success).toBe(true);
  });

  it('progress: a cancelled run with its result; null for an unknown run', () => {
    expect(EvalSuiteProgressOutputSchema.safeParse({ progress }).success).toBe(true);
    expect(EvalSuiteProgressOutputSchema.safeParse({ progress: null }).success).toBe(true);
    expect(
      EvalSuiteProgressOutputSchema.safeParse({
        progress: {
          ...progress,
          state: 'finished',
          result: {
            run: null,
            invalid: false,
            comparison: [
              {
                suiteId: 'engineer',
                baselineRunId: 'w1',
                paired: { tasks: 10, delta: -0.2, ci95: [-0.3, -0.1], before: 1, now: 0.8 },
                severity: 'hard',
                changed: ['model'],
                verdict: 'would alert (hard)',
              },
            ],
          },
        },
      }).success,
    ).toBe(true);
    expect(
      EvalSuiteProgressOutputSchema.safeParse({ progress: { ...progress, state: 'done' } }).success,
    ).toBe(false);
  });
});

describe('evalSuite.importPublic / importState (plan 02b S6)', () => {
  it('input: a public suite id and an optional integer limit of 1 or more', () => {
    expect(EvalSuiteImportInputSchema.safeParse({ suiteId: 'swebench-verified' }).success).toBe(
      true,
    );
    expect(
      EvalSuiteImportInputSchema.safeParse({ suiteId: 'swebench-verified', limit: 5 }).success,
    ).toBe(true);
    for (const bad of [
      { suiteId: 'engineer' },
      { suiteId: 'swebench-verified', limit: 0 },
      { suiteId: 'swebench-verified', limit: 1.5 },
      { suiteId: 'swebench-verified', extra: 1 },
    ]) {
      expect(EvalSuiteImportInputSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('output: idle, running, done and failed states', () => {
    for (const state of [
      { state: 'idle' },
      { state: 'running', suiteId: 'swebench-verified', limit: 3, startedAt: 1 },
      { state: 'done', suiteId: 'swebench-verified', imported: 3, rows: 500, finishedAt: 2 },
      { state: 'failed', suiteId: 'swebench-verified', error: 'not published yet' },
    ]) {
      expect(EvalSuiteImportOutputSchema.safeParse({ state }).success).toBe(true);
    }
    expect(EvalSuiteImportOutputSchema.safeParse({ state: { state: 'busy' } }).success).toBe(false);
  });
});
