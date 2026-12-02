import { describe, expect, it } from 'vitest';
import { type AttemptRow, evalsDbPath, SQLiteEvalStore } from '../index';

function memoryStore(): SQLiteEvalStore {
  return new SQLiteEvalStore(':memory:');
}

function attemptRow(overrides: Partial<AttemptRow> = {}): AttemptRow {
  return {
    attemptId: 'att-1',
    runId: 'run-1',
    suiteId: 'engineer',
    taskId: 'engineer/bug/a',
    split: 'train',
    attempt: 1,
    outcome: 'pass',
    score: 1,
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 0.01,
    graderCostUsd: 0,
    latencyMs: 100,
    toolCalls: 0,
    infraRetries: 0,
    escalations: 0,
    seed: 42,
    checkerDetail: 'ok',
    createdAt: 1,
    ...overrides,
  };
}

function seedRun(
  store: SQLiteEvalStore,
  runId = 'run-1',
  planned = 10,
  opts: { startedAt?: number } = {},
): void {
  store.startRun({
    runId,
    trigger: 'cli',
    plannedAttempts: planned,
    budgetUsd: 3,
    startedAt: opts.startedAt ?? 1000,
  });
}

describe('SQLiteEvalStore — recordAttempt idempotency', () => {
  it('does not double-count (run_id, task_id, attempt) on resume', () => {
    const store = memoryStore();
    seedRun(store);
    const row = attemptRow();
    store.recordAttempt(row);
    store.recordAttempt({ ...row, checkerDetail: 'second write' });
    expect(store.attempts('run-1')).toHaveLength(1);
    expect(store.attempts('run-1')[0]?.checkerDetail).toBe('ok');
    store.close();
  });
});

describe('SQLiteEvalStore — trend ordering', () => {
  it('orders by started_at then rowid ascending', () => {
    const store = memoryStore();
    const t = 5000;
    for (const runId of ['r-b', 'r-a', 'r-c']) {
      seedRun(store, runId, 1, { startedAt: t });
      store.recordAttempt(attemptRow({ runId, attemptId: `${runId}-att`, suiteId: 'engineer' }));
      store.finishRun(runId, {
        status: 'completed',
        spentUsd: 0.1,
        graderCostUsd: 0,
        completedAttempts: 1,
        infraErrorRate: 0,
        finishedAt: t + 1,
      });
    }
    const trend = store.trend('engineer', 10);
    expect(trend.map((p) => p.runId)).toEqual(['r-b', 'r-a', 'r-c']);
    store.close();
  });
});

describe('SQLiteEvalStore — latestRun valid filter', () => {
  it('returns only completed or coverage-valid budget_stopped runs', () => {
    const store = memoryStore();
    const suite = 'engineer';

    seedRun(store, 'completed-ok', 10);
    for (let i = 0; i < 10; i++) {
      store.recordAttempt(
        attemptRow({
          runId: 'completed-ok',
          attemptId: `c-${i}`,
          taskId: `t-${i}`,
          attempt: i + 1,
        }),
      );
    }
    store.finishRun('completed-ok', {
      status: 'completed',
      spentUsd: 1,
      graderCostUsd: 0,
      completedAttempts: 10,
      infraErrorRate: 0,
      finishedAt: 2,
    });

    seedRun(store, 'budget-valid', 10);
    for (let i = 0; i < 8; i++) {
      store.recordAttempt(
        attemptRow({
          runId: 'budget-valid',
          attemptId: `b-${i}`,
          taskId: `bt-${i}`,
          attempt: i + 1,
        }),
      );
    }
    store.finishRun('budget-valid', {
      status: 'budget_stopped',
      spentUsd: 1,
      graderCostUsd: 0,
      completedAttempts: 8,
      infraErrorRate: 0,
      finishedAt: 3,
    });

    seedRun(store, 'budget-invalid', 10);
    for (let i = 0; i < 5; i++) {
      store.recordAttempt(
        attemptRow({
          runId: 'budget-invalid',
          attemptId: `bi-${i}`,
          taskId: `bit-${i}`,
          attempt: i + 1,
        }),
      );
    }
    store.finishRun('budget-invalid', {
      status: 'invalid',
      spentUsd: 0.5,
      graderCostUsd: 0,
      completedAttempts: 5,
      infraErrorRate: 0,
      finishedAt: 4,
    });

    seedRun(store, 'still-running', 10);
    store.recordAttempt(attemptRow({ runId: 'still-running', attemptId: 'sr-1' }));

    expect(store.latestRun(suite, { status: 'valid' })?.runId).toBe('budget-valid');

    store.close();
  });
});

describe('SQLiteEvalStore — resume', () => {
  it('lists attempts already recorded for a running run', () => {
    const store = memoryStore();
    seedRun(store, 'run-resume', 3);
    store.recordAttempt(attemptRow({ runId: 'run-resume', attemptId: 'a1', attempt: 1 }));
    store.recordAttempt(
      attemptRow({ runId: 'run-resume', attemptId: 'a2', taskId: 'engineer/bug/b', attempt: 1 }),
    );
    const listed = store.attempts('run-resume');
    expect(listed.map((a) => a.attemptId).sort()).toEqual(['a1', 'a2']);
    expect(store.run('run-resume')?.status).toBe('running');
    store.close();
  });
});

describe('SQLiteEvalStore — path helper', () => {
  it('evalsDbPath nests under dataDir/evals/', () => {
    expect(evalsDbPath('/home/.ethos')).toBe('/home/.ethos/evals/evals.db');
  });
});
