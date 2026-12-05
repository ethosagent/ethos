import { describe, expect, it } from 'vitest';
import { contract } from '../router';
import {
  EvalSuiteCompareOutputSchema,
  EvalSuiteGetRunOutputSchema,
  EvalSuiteListOutputSchema,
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
  it('exposes list, trend, getRun and compare (read only; starting a run is not here)', () => {
    expect(Object.keys(contract.evalSuite).sort()).toEqual(['compare', 'getRun', 'list', 'trend']);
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
