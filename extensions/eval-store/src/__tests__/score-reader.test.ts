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
