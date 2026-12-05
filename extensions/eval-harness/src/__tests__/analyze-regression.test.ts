// plan 02, F1 — analyzeRun: task status (D10), regression alerts (D11),
// `changed` (D13) and split scores (D9), per suite (R11). Table-driven over
// synthetic attempts in an in-memory store that implements the port.

import { describe, expect, it } from 'vitest';
import { analyzeRun, regressionSeverity } from '../analyze';
import { deps, FakeStore, fp, OUTCOMES, regression, SUITE, tasks } from './analyze-fixtures';

describe('analyzeRun — regression alert (D11)', () => {
  const cases: Array<{ name: string; n: number; failing: number; want: 'soft' | 'hard' | null }> = [
    { name: 'soft: CI upper < 0 and delta −5 points', n: 100, failing: 5, want: 'soft' },
    { name: 'soft at exactly −3 points with CI upper < 0', n: 300, failing: 9, want: 'soft' },
    { name: 'no alert: delta −5 points but CI reaches 0', n: 40, failing: 2, want: null },
    { name: 'no alert: CI upper < 0 but delta only −2 points', n: 400, failing: 8, want: null },
    { name: 'hard at −10 points regardless of CI', n: 10, failing: 1, want: 'hard' },
    { name: 'no alert without a drop', n: 50, failing: 0, want: null },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const { store, suite } = regression(c.n, c.failing);
      expect(suite?.alert?.severity ?? null).toBe(c.want);
      expect(store.alertRows.map((a) => a.severity)).toEqual(c.want === null ? [] : [c.want]);
    });
  }

  it('the CI conditions hold for the soft cases (pure rule)', () => {
    const rows: Array<[number, [number, number], 'soft' | 'hard' | null]> = [
      [-0.03, [-0.06, -0.001], 'soft'],
      [-0.0299, [-0.06, -0.001], null],
      [-0.05, [-0.09, 0], null],
      [-0.1, [-0.3, 0.05], 'hard'],
      [-0.2, [-0.3, -0.1], 'hard'],
      [0.05, [0.01, 0.09], null],
    ];
    for (const [delta, ci95, want] of rows) {
      expect(regressionSeverity({ tasks: 10, delta, ci95 })).toBe(want);
    }
  });

  it('writes one alert row per run and suite, idempotent on re-analysis', () => {
    const { store } = regression(10, 2);
    analyzeRun('night', deps(store));
    expect(store.alertRows).toHaveLength(1);
    expect(store.alertRows[0]).toMatchObject({
      alertId: 'night--demo',
      runId: 'night',
      baselineRunId: 'base',
      suiteId: SUITE,
      severity: 'hard',
      createdAt: 1_000,
    });
    expect(store.alertRows[0]?.delta).toBeCloseTo(-0.2, 12);
    // U7: both pass rates over the paired (shared) task set, for the channel text.
    const shared = JSON.parse(store.alertRows[0]?.changedJson ?? '{}').shared;
    expect(shared.tasks).toBe(10);
    expect(shared.now - shared.before).toBeCloseTo(store.alertRows[0]?.delta ?? Number.NaN, 12);
  });

  it('flaky tasks are excluded from the paired set', () => {
    const store = new FakeStore();
    store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
    store.addRun('night', {
      trigger: 'nightly',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 1) } },
    });
    // t0 is the only task that dropped; it is flaky, so nothing regressed.
    store.statuses.set('engineer/a/t0', {
      taskId: 'engineer/a/t0',
      status: 'flaky',
      reason: 'seeded',
      since: 0,
      updatedAt: 0,
    });
    const suite = analyzeRun('night', deps(store)).suites[0];
    expect(suite?.paired).toMatchObject({ tasks: 9, delta: 0 });
    expect(suite?.alert).toBeNull();
    expect(suite?.flaky).toEqual(['engineer/a/t0']);
    expect(store.alertRows).toEqual([]);
  });

  it('names the categories that moved the most', () => {
    const store = new FakeStore();
    const base = { ...tasks(4, 0, 'a'), ...tasks(4, 0, 'b'), ...tasks(4, 0, 'c') };
    const now = { ...tasks(4, 4, 'a'), ...tasks(4, 1, 'b'), ...tasks(4, 0, 'c') };
    store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: base } } });
    store.addRun('night', {
      trigger: 'nightly',
      startedAt: 2,
      suites: { [SUITE]: { tasks: now } },
    });
    const alert = analyzeRun('night', deps(store)).suites[0]?.alert;
    expect(alert?.categories).toEqual([
      { category: 'a', tasks: 4, delta: -1 },
      { category: 'b', tasks: 4, delta: -0.25 },
    ]);
    const stored = JSON.parse(store.alertRows[0]?.changedJson ?? '{}');
    expect(stored.categories.map((c: { category: string }) => c.category)).toEqual(['a', 'b']);
  });

  it('compares a weekly run against the previous valid weekly run, not itself', () => {
    const store = new FakeStore();
    store.addRun('w1', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
    store.addRun('w2', { startedAt: 2, suites: { [SUITE]: { tasks: tasks(10, 5) } } });
    const suite = analyzeRun('w2', deps(store)).suites[0];
    expect(suite?.alert).toMatchObject({ severity: 'hard', baselineRunId: 'w1' });
  });

  // `monthly` is the public-suite schedule (plan 02b D11): ~50 instances at one
  // attempt is too noisy to alert on, so it is scored and trended, never alerted.
  for (const trigger of ['cli', 'api', 'monthly'] as const) {
    it(`a ${trigger} run writes no alert, even at a ≥ 10-point drop (R17, 02b D11)`, () => {
      const store = new FakeStore();
      store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
      store.addRun('adhoc', {
        trigger,
        startedAt: 2,
        suites: { [SUITE]: { tasks: tasks(10, 5), fp: fp({ model: 'model-b' }) } },
      });
      const suite = analyzeRun('adhoc', deps(store)).suites[0];
      expect(suite?.alert).toBeNull();
      expect(suite?.paired).toBeNull();
      expect(store.alertRows).toEqual([]);
    });
  }

  it('no baseline, no alert', () => {
    const store = new FakeStore();
    store.addRun('night', {
      trigger: 'nightly',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 5) } },
    });
    expect(analyzeRun('night', deps(store)).suites[0]?.alert).toBeNull();
    expect(store.alertRows).toEqual([]);
  });
});

describe('analyzeRun — an invalid run (per suite, R11)', () => {
  it('produces no alert and no status change for the invalid suite', () => {
    const store = new FakeStore();
    store.addRun('w1', {
      startedAt: 1,
      suites: { [SUITE]: { tasks: { 'engineer/a/x': OUTCOMES.disagree } } },
    });
    analyzeRun('w1', deps(store));
    store.addRun('base', {
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 0) }, other: { tasks: tasks(10, 0, 'o') } },
    });
    analyzeRun('base', deps(store));
    const writesBefore = store.statusWrites.length;
    // demo is invalid in w3 (its second disagreement would flag x, and it dropped 100%);
    // other is valid in the same run and still gets its alert.
    store.addRun('w3', {
      startedAt: 3,
      suites: {
        [SUITE]: {
          status: 'invalid',
          tasks: { ...tasks(10, 10), 'engineer/a/x': OUTCOMES.disagree },
        },
        other: { tasks: tasks(10, 10, 'o') },
      },
    });
    const result = analyzeRun('w3', deps(store));
    const demo = result.suites.find((s) => s.suiteId === SUITE);
    expect(demo).toMatchObject({ status: 'invalid', alert: null, statusChanges: [], scores: null });
    expect(store.statusWrites.slice(writesBefore)).toEqual([]);
    expect(store.taskStatus('engineer/a/x')).toBeNull();
    expect(store.alertRows.map((a) => a.suiteId)).toEqual(['other']);
  });

  it('a run that is not in the store yields no analysis', () => {
    expect(analyzeRun('missing', deps(new FakeStore()))).toEqual({ runId: 'missing', suites: [] });
  });
});
