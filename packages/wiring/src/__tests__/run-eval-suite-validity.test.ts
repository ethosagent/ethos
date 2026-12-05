import { type RunSummary, sampleTasks, splitOf } from '@ethosagent/eval-harness';
import { SQLiteEvalStore } from '@ethosagent/eval-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EvalSuiteEnv, runEvalSuiteWith } from '../eval-run';
import {
  config,
  env,
  fixtureAfterEach,
  fixtureBeforeEach,
  openStore,
  spec,
  suitesDir,
  TASKS,
  writeSuite,
} from './run-eval-suite-fixtures';

beforeEach(fixtureBeforeEach);
afterEach(fixtureAfterEach);

describe('runEvalSuite — per-suite validity and fingerprint (R11)', () => {
  // Every attempt of suite `infra` is an infra_error, so the RUN is invalid
  // (50% infra); suite `demo` must stay valid and keep its own key.
  const infraChecker: EvalSuiteEnv['checker'] = async (_spec, ctx) => {
    if (ctx.workspaceDir.includes('--infra--')) {
      return { pass: false, score: 0, detail: 'docker down', graderCostUsd: 0, infra: true };
    }
    const pass = ctx.finalText.includes('PASS');
    return { pass, score: pass ? 1 : 0, detail: 'stub', graderCostUsd: 0, infra: false };
  };

  async function runWithFakeBackoff(run: Promise<RunSummary>): Promise<RunSummary> {
    let settled = false;
    run.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    while (!settled) {
      await vi.advanceTimersByTimeAsync(5_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return run;
  }

  it("suite B's infra failures do not invalidate suite A's latestRun or trend", async () => {
    writeSuite(suitesDir, 'infra', 'engineer');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let summary: RunSummary;
    try {
      summary = await runWithFakeBackoff(
        runEvalSuiteWith(
          config,
          spec({ suites: ['demo', 'infra'] }),
          env({ checker: infraChecker }),
        ),
      );
    } finally {
      vi.useRealTimers();
    }
    expect(summary.status).toBe('invalid');
    expect(summary.stopReason).toBeUndefined();
    const bySuite = new Map(summary.perSuite.map((s) => [s.suiteId, s]));
    expect(bySuite.get('demo')?.status).toBe('valid');
    expect(bySuite.get('infra')?.status).toBe('invalid');
    // U6: each suite carries its own infra rate and coverage, persisted in summary_json.
    expect(bySuite.get('demo')).toMatchObject({ infraErrorRate: 0, coverage: 1 });
    expect(bySuite.get('infra')?.infraErrorRate).toBe(1);

    const store = openStore();
    try {
      expect(store.latestRun('demo', { status: 'valid' })?.runId).toBe(summary.runId);
      expect(store.latestRun('infra', { status: 'valid' })).toBeNull();
      expect(store.trend('demo', 10).map((p) => p.runId)).toEqual([summary.runId]);
      expect(store.trend('infra', 10)).toEqual([]);
      const stored = JSON.parse(store.run(summary.runId)?.summaryJson ?? '{}').perSuite;
      expect(stored.find((p: { suiteId: string }) => p.suiteId === 'infra')).toMatchObject({
        infraErrorRate: 1,
      });
    } finally {
      store.close();
    }
  });

  it("changing suite B's version leaves suite A's key alone", async () => {
    writeSuite(suitesDir, 'other', 'engineer');
    const first = await runEvalSuiteWith(config, spec({ suites: ['demo', 'other'] }), env());
    writeSuite(suitesDir, 'other', 'engineer', '4');
    const second = await runEvalSuiteWith(config, spec({ suites: ['demo', 'other'] }), env());
    const key = (s: RunSummary, id: string) =>
      s.perSuite.find((p) => p.suiteId === id)?.fingerprintKey;
    expect(key(second, 'demo')).toBe(key(first, 'demo'));
    expect(key(second, 'other')).not.toBe(key(first, 'other'));
    expect(second.fingerprintKey).not.toBe(first.fingerprintKey);
    const store = openStore();
    try {
      expect(store.latestRun('demo', { status: 'valid' })?.suiteFingerprintKey).toBe(
        key(second, 'demo'),
      );
    } finally {
      store.close();
    }
  });
});

describe('runEvalSuite — nightly sample (D11, plan 02 F1)', () => {
  const taskIds = TASKS.map((t) => `engineer/demo/${t.slug}`);

  it('runs exactly the tasks the sampler picks, over both splits', async () => {
    const sample = { perPersonality: 2, seed: 'seed-x' };
    const summary = await runEvalSuiteWith(config, spec({ split: 'all', sample }), env());
    const expected = sampleTasks({
      tasks: taskIds.map((id) => ({
        id,
        personality: 'engineer',
        category: 'demo',
        split: splitOf(id),
      })),
      statusOf: () => undefined,
      samplePerPersonality: 2,
      seed: 'seed-x',
      budgetUsdLeft: 10,
      perTaskBudgetCapUsd: 1,
    });
    expect(expected.taskIds).toHaveLength(2);
    const store = openStore();
    try {
      const ran = store.attempts(summary.runId).map((r) => r.taskId);
      expect(ran.sort()).toEqual(expected.taskIds);
      expect(store.run(summary.runId)?.plannedAttempts).toBe(2);
      expect(JSON.parse(store.run(summary.runId)?.specJson ?? '{}').suiteTaskIds).toEqual({
        demo: expected.taskIds,
      });
    } finally {
      store.close();
    }
  });

  it('leaves saturated and retired tasks out of the sample', async () => {
    const store = openStore();
    try {
      // Statuses are analyzeRun's to write; seeding the table directly stands in for it.
      store.db
        .prepare(
          'INSERT INTO eval_task_status (task_id, status, reason, since, updated_at) VALUES (?, ?, ?, 0, 0)',
        )
        .run('engineer/demo/t0', 'saturated', 'seeded');
      store.db
        .prepare(
          'INSERT INTO eval_task_status (task_id, status, reason, since, updated_at) VALUES (?, ?, ?, 0, 0)',
        )
        .run('engineer/demo/t4', 'retired', 'seeded');
    } finally {
      store.close();
    }
    const summary = await runEvalSuiteWith(
      config,
      spec({ split: 'all', sample: { perPersonality: 40, seed: 's' } }),
      env(),
    );
    const after = openStore();
    try {
      expect(after.attempts(summary.runId).map((r) => r.taskId)).toEqual(['engineer/demo/t1']);
    } finally {
      after.close();
    }
  });

  it('keeps the suite fingerprint of the full bank, so a sample does not change the key', async () => {
    const full = await runEvalSuiteWith(config, spec({ split: 'all' }), env());
    const sampled = await runEvalSuiteWith(
      config,
      spec({ split: 'all', sample: { perPersonality: 1, seed: 's' } }),
      env(),
    );
    expect(sampled.perSuite[0]?.fingerprintKey).toBe(full.perSuite[0]?.fingerprintKey);
  });
});

describe('runEvalSuite — flaky tasks leave the headline (D10, R14)', () => {
  function seedStatus(taskId: string, status: 'flaky' | 'retired'): void {
    const store = openStore();
    try {
      // Statuses are analyzeRun's to write; seeding the table directly stands in for it.
      store.db
        .prepare(
          'INSERT INTO eval_task_status (task_id, status, reason, since, updated_at) VALUES (?, ?, ?, 0, 0)',
        )
        .run(taskId, status, 'seeded');
    } finally {
      store.close();
    }
  }

  it('excludes a flaky task from pass@1 and lists it in its own column', async () => {
    seedStatus('engineer/demo/t1', 'flaky');
    const summary = await runEvalSuiteWith(config, spec({ split: 'all' }), env());
    const [train, heldout, all] = summary.perSuite;
    // t1 (the failing train task) is flaky: the headline is t0 alone for train.
    expect(train).toMatchObject({
      tasks: 1,
      pass1: 1,
      flakyTasks: 1,
      flakyTaskIds: ['engineer/demo/t1'],
    });
    expect(heldout).toMatchObject({ tasks: 1, pass1: 1, flakyTasks: 0, flakyTaskIds: [] });
    expect(all).toMatchObject({ tasks: 2, pass1: 1, flakyTaskIds: ['engineer/demo/t1'] });
    const store = openStore();
    try {
      expect(JSON.parse(store.run(summary.runId)?.summaryJson ?? '{}').perSuite[0]).toMatchObject({
        flakyTasks: 1,
        flakyTaskIds: ['engineer/demo/t1'],
      });
    } finally {
      store.close();
    }
  });

  it('excludes a retired task from the headline without listing it as flaky', async () => {
    seedStatus('engineer/demo/t1', 'retired');
    const summary = await runEvalSuiteWith(config, spec(), env());
    expect(summary.perSuite[0]).toMatchObject({ tasks: 1, pass1: 1, flakyTasks: 0 });
  });
});

describe('runEvalSuite — analyzeRun after the run (plan 02 F1)', () => {
  it('writes a regression alert against the last valid weekly run', async () => {
    const weekly = await runEvalSuiteWith(
      config,
      spec({ split: 'all', trigger: 'weekly' }),
      env({
        checker: async () => ({
          pass: true,
          score: 1,
          detail: 'ok',
          graderCostUsd: 0,
          infra: false,
        }),
      }),
    );
    const nightly = await runEvalSuiteWith(
      config,
      spec({ split: 'all', trigger: 'nightly' }),
      env(),
    );
    const store = openStore();
    try {
      expect(store.alerts(weekly.runId)).toEqual([]);
      const alerts = store.alerts(nightly.runId);
      // All three passed weekly; t1 fails now: delta −1/3 → hard.
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        alertId: `${nightly.runId}--demo`,
        baselineRunId: weekly.runId,
        suiteId: 'demo',
        severity: 'hard',
      });
      expect(alerts[0]?.delta).toBeCloseTo(-1 / 3, 12);
      expect(JSON.parse(alerts[0]?.changedJson ?? '{}').changed).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('reports an analyzeRun failure to onError and still returns the summary', async () => {
    const errors: unknown[] = [];
    vi.spyOn(SQLiteEvalStore.prototype, 'recentRuns').mockImplementation(() => {
      throw new Error('analysis broke');
    });
    const summary = await runEvalSuiteWith(config, spec(), env({ onError: (e) => errors.push(e) }));
    expect(summary.status).toBe('completed');
    expect(errors).toEqual([new Error('analysis broke')]);
  });
});
