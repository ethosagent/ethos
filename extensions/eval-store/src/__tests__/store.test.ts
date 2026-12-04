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
  it('skips a newer under-coverage budget_stopped and returns the prior valid run', () => {
    const store = memoryStore();
    const suite = 'engineer';

    seedRun(store, 'older-valid', 4, { startedAt: 1000 });
    for (let i = 0; i < 4; i++) {
      store.recordAttempt(
        attemptRow({
          runId: 'older-valid',
          attemptId: `ov-${i}`,
          taskId: `ovt-${i}`,
          attempt: i + 1,
        }),
      );
    }
    store.finishRun('older-valid', {
      status: 'completed',
      spentUsd: 1,
      graderCostUsd: 0,
      completedAttempts: 4,
      infraErrorRate: 0,
      finishedAt: 1001,
    });

    seedRun(store, 'newer-thin', 4, { startedAt: 2000 });
    for (let i = 0; i < 3; i++) {
      store.recordAttempt(
        attemptRow({
          runId: 'newer-thin',
          attemptId: `nt-${i}`,
          taskId: `ntt-${i}`,
          attempt: i + 1,
        }),
      );
    }
    store.finishRun('newer-thin', {
      status: 'budget_stopped',
      spentUsd: 0.5,
      graderCostUsd: 0,
      completedAttempts: 3,
      infraErrorRate: 0,
      finishedAt: 2001,
    });

    expect(store.latestRun(suite, { status: 'valid' })?.runId).toBe('older-valid');
    store.close();
  });

  it('excludes budget_stopped at 7/10 and allows 8/10', () => {
    const store = memoryStore();
    const suite = 'engineer';

    seedRun(store, 'stopped-7', 10, { startedAt: 1000 });
    for (let i = 0; i < 7; i++) {
      store.recordAttempt(
        attemptRow({
          runId: 'stopped-7',
          attemptId: `s7-${i}`,
          taskId: `s7t-${i}`,
          attempt: i + 1,
        }),
      );
    }
    store.finishRun('stopped-7', {
      status: 'budget_stopped',
      spentUsd: 0.7,
      graderCostUsd: 0,
      completedAttempts: 7,
      infraErrorRate: 0,
      finishedAt: 1001,
    });

    seedRun(store, 'stopped-8', 10, { startedAt: 2000 });
    for (let i = 0; i < 8; i++) {
      store.recordAttempt(
        attemptRow({
          runId: 'stopped-8',
          attemptId: `s8-${i}`,
          taskId: `s8t-${i}`,
          attempt: i + 1,
        }),
      );
    }
    store.finishRun('stopped-8', {
      status: 'budget_stopped',
      spentUsd: 0.8,
      graderCostUsd: 0,
      completedAttempts: 8,
      infraErrorRate: 0,
      finishedAt: 2001,
    });

    expect(store.latestRun(suite, { status: 'valid' })?.runId).toBe('stopped-8');
    expect(store.latestRun(suite, { status: 'valid' })?.runId).not.toBe('stopped-7');
    store.close();
  });

  it('applies trigger after validity so an older matching trigger wins', () => {
    const store = memoryStore();
    const suite = 'engineer';

    seedRun(store, 'cli-valid', 4, { startedAt: 1000 });
    for (let i = 0; i < 4; i++) {
      store.recordAttempt(
        attemptRow({
          runId: 'cli-valid',
          attemptId: `cv-${i}`,
          taskId: `cvt-${i}`,
          attempt: i + 1,
        }),
      );
    }
    store.finishRun('cli-valid', {
      status: 'completed',
      spentUsd: 1,
      graderCostUsd: 0,
      completedAttempts: 4,
      infraErrorRate: 0,
      finishedAt: 1001,
    });

    store.startRun({
      runId: 'nightly-thin',
      trigger: 'nightly',
      plannedAttempts: 4,
      budgetUsd: 3,
      startedAt: 2000,
    });
    for (let i = 0; i < 3; i++) {
      store.recordAttempt(
        attemptRow({
          runId: 'nightly-thin',
          attemptId: `nv-${i}`,
          taskId: `nvt-${i}`,
          attempt: i + 1,
        }),
      );
    }
    store.finishRun('nightly-thin', {
      status: 'budget_stopped',
      spentUsd: 0.5,
      graderCostUsd: 0,
      completedAttempts: 3,
      infraErrorRate: 0,
      finishedAt: 2001,
    });

    expect(store.latestRun(suite, { status: 'valid', trigger: 'cli' })?.runId).toBe('cli-valid');
    store.close();
  });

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

describe('SQLiteEvalStore — recordAttempt artefact_path', () => {
  it('leaves artefact_path null when the sink passes finalText only', () => {
    const store = memoryStore();
    seedRun(store);
    store.recordAttempt(
      attemptRow({
        finalText: 'This is the assistant reply, not a filesystem path.',
      }),
    );
    expect(store.attempts('run-1')[0]?.artefactPath).toBeUndefined();
    store.close();
  });

  it('stores artefactPath when the row carries a real path', () => {
    const store = memoryStore();
    seedRun(store);
    const path = 'homes/run-1/att-1/transcript.txt';
    store.recordAttempt(attemptRow({ artefactPath: path }));
    expect(store.attempts('run-1')[0]?.artefactPath).toBe(path);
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

function finishOk(
  store: SQLiteEvalStore,
  runId: string,
  status: 'completed' | 'failed' | 'invalid' = 'completed',
): void {
  store.finishRun(runId, {
    status,
    spentUsd: 0,
    graderCostUsd: 0,
    completedAttempts: 1,
    infraErrorRate: 0,
    finishedAt: 9999,
  });
}

describe('SQLiteEvalStore — trend validity and window', () => {
  it('returns only valid completed runs, newest N in ascending order', () => {
    const store = memoryStore();
    for (let i = 1; i <= 4; i++) {
      const runId = `ok-${i}`;
      seedRun(store, runId, 1, { startedAt: i * 100 });
      store.recordAttempt(attemptRow({ runId, attemptId: `${runId}-a`, taskId: `t-${i}` }));
      finishOk(store, runId);
    }
    seedRun(store, 'bad-failed', 1, { startedAt: 450 });
    store.recordAttempt(attemptRow({ runId: 'bad-failed', attemptId: 'bf-a', taskId: 'tf' }));
    finishOk(store, 'bad-failed', 'failed');
    seedRun(store, 'bad-running', 1, { startedAt: 460 });
    store.recordAttempt(attemptRow({ runId: 'bad-running', attemptId: 'br-a', taskId: 'tr' }));
    seedRun(store, 'bad-invalid', 1, { startedAt: 470 });
    store.recordAttempt(attemptRow({ runId: 'bad-invalid', attemptId: 'bi-a', taskId: 'ti' }));
    finishOk(store, 'bad-invalid', 'invalid');

    expect(store.trend('engineer', 10).map((p) => p.runId)).toEqual([
      'ok-1',
      'ok-2',
      'ok-3',
      'ok-4',
    ]);
    expect(store.trend('engineer', 2).map((p) => p.runId)).toEqual(['ok-3', 'ok-4']);
    store.close();
  });

  it('excludes infra_error attempts from the pass-rate denominator', () => {
    const store = memoryStore();
    seedRun(store, 'r', 3, { startedAt: 1 });
    store.recordAttempt(attemptRow({ runId: 'r', attemptId: 'a1', taskId: 't1' }));
    store.recordAttempt(
      attemptRow({ runId: 'r', attemptId: 'a2', taskId: 't2', outcome: 'fail', score: 0 }),
    );
    store.recordAttempt(
      attemptRow({ runId: 'r', attemptId: 'a3', taskId: 't3', outcome: 'infra_error', score: 0 }),
    );
    finishOk(store, 'r');
    expect(store.trend('engineer', 5)[0]?.passRate).toBe(0.5);
    store.close();
  });
});

describe('SQLiteEvalStore — attempt source', () => {
  it('persists and returns the task source kind', () => {
    const store = memoryStore();
    seedRun(store);
    store.recordAttempt(attemptRow({ source: 'mined' }));
    store.recordAttempt(attemptRow({ attemptId: 'att-2', taskId: 'other' }));
    const rows = store.attempts('run-1');
    expect(rows[0]?.source).toBe('mined');
    expect(rows[1]?.source).toBeUndefined();
    store.close();
  });
});

describe('SQLiteEvalStore — existingAttempts', () => {
  it('lists recorded (taskId, attempt) pairs deterministically', () => {
    const store = memoryStore();
    seedRun(store);
    store.recordAttempt(attemptRow({ attemptId: 'x1', taskId: 'b', attempt: 2 }));
    store.recordAttempt(attemptRow({ attemptId: 'x2', taskId: 'a', attempt: 1 }));
    store.recordAttempt(attemptRow({ attemptId: 'x3', taskId: 'b', attempt: 1 }));
    expect(store.existingAttempts('run-1')).toEqual([
      { taskId: 'a', attempt: 1 },
      { taskId: 'b', attempt: 1 },
      { taskId: 'b', attempt: 2 },
    ]);
    expect(store.existingAttempts('nope')).toEqual([]);
    store.close();
  });
});
