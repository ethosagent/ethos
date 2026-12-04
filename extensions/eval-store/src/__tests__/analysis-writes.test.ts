// The analyzeRun write side (plan 02, F1): task status upserts, alert rows,
// and the per-suite run window analyzeRun reads (R11).

import { describe, expect, it } from 'vitest';
import { type AlertRow, SQLiteEvalStore } from '../index';

function memoryStore(): SQLiteEvalStore {
  return new SQLiteEvalStore(':memory:');
}

function alert(overrides: Partial<AlertRow> = {}): AlertRow {
  return {
    alertId: 'run-1--demo',
    runId: 'run-1',
    baselineRunId: 'run-0',
    suiteId: 'demo',
    severity: 'soft',
    delta: -0.05,
    ciLow: -0.09,
    ciHigh: -0.01,
    changedJson: '{"changed":["model"]}',
    createdAt: 100,
    ...overrides,
  };
}

type SuiteVerdict = { suiteId: string; status: 'valid' | 'invalid'; key: string };

function seedRun(
  store: SQLiteEvalStore,
  runId: string,
  opts: { startedAt: number; trigger: 'weekly' | 'nightly'; suites: SuiteVerdict[] },
): void {
  store.startRun({
    runId,
    trigger: opts.trigger,
    plannedAttempts: opts.suites.length,
    budgetUsd: 1,
    startedAt: opts.startedAt,
  });
  for (const s of opts.suites) {
    store.recordAttempt({
      attemptId: `${runId}-${s.suiteId}`,
      runId,
      suiteId: s.suiteId,
      taskId: `engineer/${s.suiteId}/t0`,
      split: 'train',
      attempt: 1,
      outcome: 'pass',
      score: 1,
      inputTokens: 1,
      outputTokens: 1,
      costUsd: 0,
      graderCostUsd: 0,
      latencyMs: 1,
      toolCalls: 0,
      infraRetries: 0,
      escalations: 0,
      seed: 1,
      checkerDetail: 'ok',
      createdAt: opts.startedAt,
    });
  }
  store.finishRun(runId, {
    status: 'completed',
    spentUsd: 0,
    graderCostUsd: 0,
    completedAttempts: opts.suites.length,
    infraErrorRate: 0,
    finishedAt: opts.startedAt + 1,
    summaryJson: JSON.stringify({
      perSuite: opts.suites.map((s) => ({
        suiteId: s.suiteId,
        split: 'train',
        status: s.status,
        fingerprintKey: s.key,
      })),
    }),
  });
}

describe('SQLiteEvalStore.upsertTaskStatus', () => {
  it('inserts, then replaces the row for the same task', () => {
    const store = memoryStore();
    store.upsertTaskStatus({
      taskId: 'engineer/demo/t0',
      status: 'flaky',
      reason: 'disagreed in 2 of 4',
      since: 10,
      updatedAt: 10,
    });
    expect(store.taskStatus('engineer/demo/t0')).toEqual({
      taskId: 'engineer/demo/t0',
      status: 'flaky',
      reason: 'disagreed in 2 of 4',
      since: 10,
      updatedAt: 10,
    });
    store.upsertTaskStatus({
      taskId: 'engineer/demo/t0',
      status: 'active',
      reason: 'consistent in 4',
      since: 20,
      updatedAt: 20,
    });
    expect(store.taskStatus('engineer/demo/t0')?.status).toBe('active');
    expect(store.taskStatus('engineer/demo/t0')?.since).toBe(20);
    store.close();
  });
});

describe('SQLiteEvalStore.insertAlert / alerts / latestAlert', () => {
  it('round-trips an alert and ignores a second write of the same id', () => {
    const store = memoryStore();
    store.insertAlert(alert());
    store.insertAlert(alert({ delta: -0.5 }));
    expect(store.alerts('run-1')).toEqual([alert()]);
    expect(store.alerts('other')).toEqual([]);
    store.close();
  });

  it('orders alerts of a run by created_at then rowid', () => {
    const store = memoryStore();
    store.insertAlert(alert({ alertId: 'b', suiteId: 's1', createdAt: 5 }));
    store.insertAlert(alert({ alertId: 'a', suiteId: 's2', createdAt: 5 }));
    store.insertAlert(alert({ alertId: 'c', suiteId: 's3', createdAt: 1 }));
    expect(store.alerts('run-1').map((a) => a.alertId)).toEqual(['c', 'b', 'a']);
    store.close();
  });

  it('latestAlert returns the newest alert of a suite, tie-broken on rowid', () => {
    const store = memoryStore();
    expect(store.latestAlert('demo')).toBeNull();
    store.insertAlert(alert({ alertId: 'x', runId: 'r1', createdAt: 5 }));
    store.insertAlert(alert({ alertId: 'y', runId: 'r2', createdAt: 5, severity: 'hard' }));
    store.insertAlert(alert({ alertId: 'z', runId: 'r3', suiteId: 'other', createdAt: 9 }));
    expect(store.latestAlert('demo')?.alertId).toBe('y');
    expect(store.latestAlert('demo')?.severity).toBe('hard');
    store.close();
  });
});

describe('SQLiteEvalStore.recentRuns (R11)', () => {
  it('lists runs valid for the suite, newest first, filtered by trigger, up to limit', () => {
    const store = memoryStore();
    seedRun(store, 'w1', {
      startedAt: 1,
      trigger: 'weekly',
      suites: [{ suiteId: 'demo', status: 'valid', key: 'k1' }],
    });
    seedRun(store, 'n1', {
      startedAt: 2,
      trigger: 'nightly',
      suites: [{ suiteId: 'demo', status: 'valid', key: 'k1' }],
    });
    // Invalid for demo, valid for other: skipped for demo only.
    seedRun(store, 'w2', {
      startedAt: 3,
      trigger: 'weekly',
      suites: [
        { suiteId: 'demo', status: 'invalid', key: 'k1' },
        { suiteId: 'other', status: 'valid', key: 'o1' },
      ],
    });
    seedRun(store, 'w3', {
      startedAt: 4,
      trigger: 'weekly',
      suites: [{ suiteId: 'demo', status: 'valid', key: 'k2' }],
    });
    seedRun(store, 'w4', {
      startedAt: 4,
      trigger: 'weekly',
      suites: [{ suiteId: 'demo', status: 'valid', key: 'k2' }],
    });

    const weekly = store.recentRuns('demo', { status: 'valid', trigger: 'weekly', limit: 10 });
    expect(weekly.map((r) => r.runId)).toEqual(['w4', 'w3', 'w1']);
    expect(weekly.map((r) => r.suiteFingerprintKey)).toEqual(['k2', 'k2', 'k1']);
    expect(
      store
        .recentRuns('demo', { status: 'valid', trigger: 'weekly', limit: 2 })
        .map((r) => r.runId),
    ).toEqual(['w4', 'w3']);
    expect(store.recentRuns('demo', { status: 'valid', limit: 10 }).map((r) => r.runId)).toEqual([
      'w4',
      'w3',
      'n1',
      'w1',
    ]);
    expect(
      store
        .recentRuns('other', { status: 'valid', trigger: 'weekly', limit: 10 })
        .map((r) => r.runId),
    ).toEqual(['w2']);
    store.close();
  });
});
