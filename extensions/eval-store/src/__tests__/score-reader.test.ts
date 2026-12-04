import { describe, expect, expectTypeOf, it } from 'vitest';
import { type EvalScoreReader, SQLiteEvalStore } from '../index';

describe('EvalScoreReader', () => {
  it('SQLiteEvalStore satisfies the read port (type level)', () => {
    expectTypeOf<SQLiteEvalStore>().toMatchTypeOf<EvalScoreReader>();
    const store = new SQLiteEvalStore(':memory:');
    const reader: EvalScoreReader = store;
    expect(reader.run('missing')).toBeNull();
    store.close();
  });

  it('latestRun({ status: "valid" }) skips invalid, failed and running runs', () => {
    const store = new SQLiteEvalStore(':memory:');
    const reader: EvalScoreReader = store;
    const runs: Array<[string, number, 'completed' | 'invalid' | 'failed' | null]> = [
      ['valid', 1, 'completed'],
      ['invalid', 2, 'invalid'],
      ['failed', 3, 'failed'],
      ['running', 4, null],
    ];
    for (const [runId, startedAt, status] of runs) {
      store.startRun({ runId, trigger: 'nightly', plannedAttempts: 1, budgetUsd: 1, startedAt });
      store.recordAttempt({
        attemptId: `${runId}-a`,
        runId,
        suiteId: 'demo',
        taskId: 'engineer/demo/t0',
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
        createdAt: startedAt,
      });
      if (status !== null) {
        store.finishRun(runId, {
          status,
          spentUsd: 0,
          graderCostUsd: 0,
          completedAttempts: 1,
          infraErrorRate: 0,
          finishedAt: startedAt + 1,
        });
      }
    }
    expect(reader.latestRun('demo', { status: 'valid' })?.runId).toBe('valid');
    expect(reader.latestRun('demo', { status: 'valid', trigger: 'weekly' })).toBeNull();
    expect(reader.latestRun('demo')?.runId).toBe('running');
    store.close();
  });
});

describe('SQLiteEvalStore.finishRun summaryJson', () => {
  it('stores the caller summary verbatim when one is given', () => {
    const store = new SQLiteEvalStore(':memory:');
    store.startRun({ runId: 'r', trigger: 'cli', plannedAttempts: 0, budgetUsd: 1, startedAt: 1 });
    store.finishRun('r', {
      status: 'completed',
      spentUsd: 0.5,
      graderCostUsd: 0,
      completedAttempts: 0,
      infraErrorRate: 0,
      finishedAt: 2,
      summaryJson: '{"perSuite":[]}',
    });
    expect(store.run('r')?.summaryJson).toBe('{"perSuite":[]}');
    store.close();
  });
});

describe('per-suite validity and key from summary_json (R11)', () => {
  function seed(store: SQLiteEvalStore, runId: string, startedAt: number): void {
    store.startRun({
      runId,
      trigger: 'nightly',
      plannedAttempts: 2,
      budgetUsd: 1,
      startedAt,
      fingerprintKey: `run-key-${runId}`,
    });
    for (const [suiteId, outcome] of [
      ['a', 'pass'],
      ['b', 'infra_error'],
    ] as const) {
      store.recordAttempt({
        attemptId: `${runId}-${suiteId}`,
        runId,
        suiteId,
        taskId: `engineer/${suiteId}/t0`,
        split: 'train',
        attempt: 1,
        outcome,
        score: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        graderCostUsd: 0,
        latencyMs: 0,
        toolCalls: 0,
        infraRetries: 0,
        escalations: 0,
        seed: 1,
        checkerDetail: '',
        createdAt: startedAt,
      });
    }
    store.finishRun(runId, {
      status: 'invalid',
      spentUsd: 0,
      graderCostUsd: 0,
      completedAttempts: 2,
      infraErrorRate: 0.5,
      finishedAt: startedAt + 1,
      summaryJson: JSON.stringify({
        runId,
        perSuite: [
          { suiteId: 'a', split: 'train', status: 'valid', fingerprintKey: 'key-a' },
          { suiteId: 'b', split: 'train', status: 'invalid', fingerprintKey: 'key-b' },
        ],
      }),
    });
  }

  it("judges latestRun and trend per suite, not by the run's status", () => {
    const store = new SQLiteEvalStore(':memory:');
    seed(store, 'r1', 1);
    seed(store, 'r2', 2);
    expect(store.latestRun('a', { status: 'valid' })?.runId).toBe('r2');
    expect(store.latestRun('a', { status: 'valid' })?.suiteFingerprintKey).toBe('key-a');
    expect(store.latestRun('b', { status: 'valid' })).toBeNull();
    expect(store.trend('a', 1).map((p) => p.runId)).toEqual(['r2']);
    expect(store.trend('a', 10).map((p) => [p.runId, p.fingerprintKey])).toEqual([
      ['r1', 'key-a'],
      ['r2', 'key-a'],
    ]);
    expect(store.trend('b', 10)).toEqual([]);
    store.close();
  });
});
