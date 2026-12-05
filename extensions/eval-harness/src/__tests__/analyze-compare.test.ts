// plan 02, F1 — analyzeRun: task status (D10), regression alerts (D11),
// `changed` (D13) and split scores (D9), per suite (R11). Table-driven over
// synthetic attempts in an in-memory store that implements the port.

import { describe, expect, it } from 'vitest';
import { analyzeRun, compareRuns, previewRegression } from '../analyze';
import { deps, FakeStore, fp, SUITE, tasks } from './analyze-fixtures';

describe('previewRegression — U14, the read-only D11 comparison', () => {
  it('decides what analyzeRun would for a cli run, and writes nothing', () => {
    const store = new FakeStore();
    store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
    store.addRun('adhoc', {
      trigger: 'cli',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 2), fp: fp({ model: 'model-b' }) } },
    });
    const [preview] = previewRegression('adhoc', { store });
    expect(preview).toMatchObject({
      suiteId: SUITE,
      baselineRunId: 'base',
      severity: 'hard',
      changed: ['model'],
    });
    expect(preview?.paired?.tasks).toBe(10);
    expect(preview?.paired?.before).toBe(1);
    expect(preview?.paired?.now).toBeCloseTo(0.8, 12);
    expect(store.alertRows).toEqual([]);
    expect(store.statusWrites).toEqual([]);

    // The same attempts as a nightly run: analyzeRun's writer reaches the same verdict.
    store.addRun('night', {
      trigger: 'nightly',
      startedAt: 3,
      suites: { [SUITE]: { tasks: tasks(10, 2) } },
    });
    expect(analyzeRun('night', deps(store)).suites[0]?.alert?.severity).toBe('hard');
  });

  it('no regression when the paired diff stays within the rule', () => {
    const store = new FakeStore();
    store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(50, 0) } } });
    store.addRun('adhoc', {
      trigger: 'cli',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(50, 0) } },
    });
    expect(previewRegression('adhoc', { store })[0]).toMatchObject({
      baselineRunId: 'base',
      severity: null,
    });
  });

  it('no weekly baseline: baselineRunId and paired are null', () => {
    const store = new FakeStore();
    store.addRun('n0', {
      trigger: 'nightly',
      startedAt: 1,
      suites: { [SUITE]: { tasks: tasks(10, 0) } },
    });
    store.addRun('adhoc', {
      trigger: 'cli',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 5) } },
    });
    expect(previewRegression('adhoc', { store })).toEqual([
      { suiteId: SUITE, baselineRunId: null, paired: null, severity: null, changed: [] },
    ]);
  });

  it('skips an invalid suite and an unknown run', () => {
    const store = new FakeStore();
    store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
    store.addRun('adhoc', {
      trigger: 'cli',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 5), status: 'invalid' } },
    });
    expect(previewRegression('adhoc', { store })).toEqual([]);
    expect(previewRegression('missing', { store })).toEqual([]);
  });
});

describe('compareRuns — the paired diff of two runs (ethos eval compare)', () => {
  it('pairs the shared tasks per suite and names the changed fingerprint fields', () => {
    const store = new FakeStore();
    store.addRun('a', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
    store.addRun('b', {
      trigger: 'cli',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(12, 3), fp: fp({ model: 'model-b' }) } },
    });
    const result = compareRuns('a', 'b', { store });
    expect(result).toHaveLength(1);
    expect(result?.[0]).toMatchObject({ suiteId: SUITE, changed: ['model'] });
    expect(result?.[0]?.paired).toMatchObject({ tasks: 10, before: 1 });
    expect(result?.[0]?.paired.delta).toBeCloseTo(-0.3, 12);
    expect(store.alertRows).toEqual([]);
    expect(store.statusWrites).toEqual([]);
  });

  it('only suites both runs scored; null when a run is missing', () => {
    const store = new FakeStore();
    store.addRun('a', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(2, 0) } } });
    store.addRun('b', { startedAt: 2, suites: { other: { tasks: tasks(2, 0) } } });
    expect(compareRuns('a', 'b', { store })).toEqual([]);
    expect(compareRuns('a', 'nope', { store })).toBeNull();
  });
});
