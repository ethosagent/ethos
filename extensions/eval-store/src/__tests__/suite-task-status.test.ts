import { describe, expect, it } from 'vitest';
import { SQLiteEvalStore } from '../index';

// plan 02 G1: the flaky / saturated / retired counts a suite shows are read
// from `eval_task_status` over the tasks that suite has ever run.

function attempt(store: SQLiteEvalStore, runId: string, suiteId: string, taskId: string): void {
  store.recordAttempt({
    attemptId: `${runId}--${taskId}`,
    runId,
    suiteId,
    taskId,
    split: 'train',
    attempt: 1,
    outcome: 'pass',
    score: 1,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    graderCostUsd: 0,
    latencyMs: 0,
    toolCalls: 0,
    infraRetries: 0,
    escalations: 0,
    seed: 0,
    checkerDetail: '',
    createdAt: 1,
  });
}

describe('taskStatusesForSuite', () => {
  it("lists the status rows of the suite's tasks only, by task id", () => {
    const store = new SQLiteEvalStore(':memory:');
    store.startRun({
      runId: 'r1',
      trigger: 'weekly',
      plannedAttempts: 3,
      budgetUsd: 1,
      startedAt: 1,
    });
    attempt(store, 'r1', 'engineer', 'engineer/a/t2');
    attempt(store, 'r1', 'engineer', 'engineer/a/t1');
    attempt(store, 'r1', 'coach', 'coach/a/t1');
    // Seeded directly: in production only analyzeRun writes these (single-owner.test.ts).
    for (const [taskId, status] of [
      ['engineer/a/t1', 'saturated'],
      ['engineer/a/t2', 'flaky'],
      ['coach/a/t1', 'retired'],
      ['engineer/a/never-ran', 'retired'],
    ] as const) {
      store.upsertTaskStatus({ taskId, status, reason: 'r', since: 1, updatedAt: 1 });
    }
    expect(store.taskStatusesForSuite('engineer').map((r) => [r.taskId, r.status])).toEqual([
      ['engineer/a/t1', 'saturated'],
      ['engineer/a/t2', 'flaky'],
    ]);
    expect(store.taskStatusesForSuite('nobody')).toEqual([]);
    store.close();
  });
});
