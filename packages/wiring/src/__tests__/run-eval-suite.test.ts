// `runEvalSuite` composition (plan 02, C4/C5 + Interfaces): suite resolution,
// the personality gate, the D13 fingerprint, the store as the runner's sink,
// and the D9 run summary. Driven with stub loops and checkers (no Docker, no
// provider) over a real `FsStorage` tree and a real `evals.db`.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, AgentLoop, RunOptions } from '@ethosagent/core';
import {
  publishableReport,
  type RunSpec,
  type RunSummary,
  type SuiteScore,
  sampleTasks,
  splitOf,
} from '@ethosagent/eval-harness';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import { FsStorage } from '@ethosagent/storage-fs';
import { EthosError } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVAL_DOCKER_UNAVAILABLE, type EvalSuiteEnv, runEvalSuiteWith } from '../eval-run';
import type { WiringConfig } from '../index';

/** Wilson 95% closed form (D9), independent of the harness implementation. */
function wilson(passed: number, n: number): [number, number] {
  const z = 1.96;
  const p = passed / n;
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return [Math.max(0, (center - margin) / denom), Math.min(1, (center + margin) / denom)];
}

const IMAGE = `ghcr.io/ethos/eval-node24@sha256:${'a'.repeat(64)}`;
// splitOf: t0 and t1 are train, t4 is held-out (pinned below).
const TASKS = [
  { slug: 't0', verdict: 'PASS', cost: 0.1, input: 10 },
  { slug: 't1', verdict: 'FAIL', cost: 0.2, input: 20 },
  { slug: 't4', verdict: 'PASS', cost: 0.3, input: 30 },
] as const;

let root: string;
let dataDir: string;
let suitesDir: string;
let runCounter = 0;

function taskYaml(personality: string, category: string, slug: string, prompt: string): string {
  return [
    'schemaVersion: 1',
    `id: ${personality}/${category}/${slug}`,
    `personality: ${personality}`,
    `category: ${category}`,
    'difficulty: easy',
    'input:',
    `  prompt: "${prompt}"`,
    'env:',
    `  image: ${IMAGE}`,
    '  network: none',
    '  memoryMb: 512',
    '  cpu: 1',
    // Long enough that the fake-timer test (infra backoff) never trips it.
    '  timeoutSec: 2000000',
    'checker:',
    '  kind: answer',
    `  run: '{"match":"contains","expected":"PASS"}'`,
    'budget:',
    '  maxCostUsd: 1',
    '  maxToolCalls: 10',
    'source:',
    '  kind: authored',
    '',
  ].join('\n');
}

function writeSuite(dir: string, suiteId: string, personality: string, version = '3'): void {
  const suiteRoot = join(dir, suiteId);
  mkdirSync(suiteRoot, { recursive: true });
  writeFileSync(
    join(suiteRoot, 'suite.yaml'),
    [
      `id: ${suiteId}`,
      `personality: ${personality}`,
      `version: "${version}"`,
      `categories: [${suiteId}]`,
      'defaults:',
      '  timeoutSec: 60',
      `  image: ${IMAGE}`,
      '  budget:',
      '    maxCostUsd: 1',
      '    maxToolCalls: 10',
      '',
    ].join('\n'),
  );
  for (const t of TASKS) {
    const taskDir = join(suiteRoot, 'tasks', t.slug);
    mkdirSync(join(taskDir, 'checker'), { recursive: true });
    writeFileSync(join(taskDir, 'checker', 'check.sh'), 'exit 0\n');
    writeFileSync(
      join(taskDir, 'task.yaml'),
      taskYaml(personality, suiteId, t.slug, `${t.slug} ${t.verdict}`),
    );
  }
}

function stubLoop(): AgentLoop {
  const loop = {
    run: async function* (prompt: string, _opts?: RunOptions): AsyncGenerator<AgentEvent> {
      const task = TASKS.find((t) => prompt.startsWith(t.slug));
      yield {
        type: 'usage',
        inputTokens: task?.input ?? 0,
        outputTokens: 5,
        estimatedCostUsd: task?.cost ?? 0,
      };
      yield { type: 'done', text: prompt, turnCount: 1 };
    },
  };
  // The stub implements only `run`, the one member SuiteRunner calls.
  return loop as unknown as AgentLoop;
}

function env(overrides: Partial<EvalSuiteEnv> = {}): EvalSuiteEnv {
  return {
    storage: new FsStorage(),
    dataDir,
    builtinSuitesDir: suitesDir,
    sandbox: async () => ({
      run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      isAvailable: () => true,
    }),
    createLoop: async () => ({ loop: stubLoop(), dispose: async () => {} }),
    checker: async (_spec, ctx) => {
      const pass = ctx.finalText.includes('PASS');
      return { pass, score: pass ? 1 : 0, detail: 'stub', graderCostUsd: 0, infra: false };
    },
    now: Date.now,
    newRunId: () => `run-${++runCounter}`,
    ethosVersion: '9.9.9',
    ...overrides,
  };
}

const config: WiringConfig = { provider: 'anthropic', model: 'model-a', apiKey: 'k' };

function spec(overrides: Partial<RunSpec> = {}): RunSpec {
  return {
    suites: ['demo'],
    split: 'train',
    attempts: 1,
    budgetUsd: 10,
    concurrency: 2,
    trigger: 'cli',
    ...overrides,
  };
}

function openStore(): SQLiteEvalStore {
  return new SQLiteEvalStore(evalsDbPath(dataDir));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'run-eval-suite-'));
  dataDir = join(root, 'home');
  suitesDir = join(root, 'suites');
  mkdirSync(dataDir, { recursive: true });
  // `engineer` is a live built-in, so the registry knows it without an install.
  writeSuite(suitesDir, 'demo', 'engineer');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('runEvalSuite fixture', () => {
  it('has two train tasks and one held-out task', () => {
    expect(TASKS.map((t) => splitOf(`engineer/demo/${t.slug}`))).toEqual([
      'train',
      'train',
      'heldout',
    ]);
  });
});

describe('runEvalSuite — summary (D9) and store rows', () => {
  it('scores a train run by hand-computed numbers and records it', async () => {
    const summary = await runEvalSuiteWith(config, spec(), env());

    expect(summary.status).toBe('completed');
    expect(summary.infraErrorRate).toBe(0);
    expect(summary.spentUsd).toBeCloseTo(0.3, 12);
    expect(summary.perSuite).toHaveLength(1);
    const train = summary.perSuite[0] as SuiteScore;
    expect(train).toMatchObject({
      suiteId: 'demo',
      split: 'train',
      tasks: 2,
      attempts: 2,
      pass1: 0.5,
      ci95: wilson(1, 2),
      costMedianUsd: 0.1,
      tokensMedian: 15,
    });
    expect(train.costPerPassUsd).toBeCloseTo(0.3, 12);
    expect(train.passAtK).toBeUndefined();

    const store = openStore();
    try {
      const run = store.run(summary.runId);
      expect(run?.status).toBe('completed');
      expect(run?.plannedAttempts).toBe(2);
      expect(run?.fingerprintKey).toBe(summary.fingerprintKey);
      expect(JSON.parse(run?.summaryJson ?? 'null')).toEqual(summary);
      const rows = store.attempts(summary.runId);
      expect(rows.map((r) => r.taskId).sort()).toEqual(['engineer/demo/t0', 'engineer/demo/t1']);
      expect(rows.every((r) => r.suiteId === 'demo' && r.split === 'train')).toBe(true);
      const fp = JSON.parse(run?.fingerprintJson ?? '{}');
      expect(fp.suites.demo).toMatchObject({
        ethosVersion: '9.9.9',
        provider: 'anthropic',
        model: 'model-a',
        personalityId: 'engineer',
        suiteVersion: '3',
        images: { [IMAGE]: `sha256:${'a'.repeat(64)}` },
        temperature: null,
      });
    } finally {
      store.close();
    }
  });

  it('scores held-out and train separately, plus combined, for split all', async () => {
    const progress: number[] = [];
    const summary = await runEvalSuiteWith(
      config,
      spec({ split: 'all' }),
      env({ onProgress: (p) => progress.push(p.completedAttempts) }),
    );
    expect(summary.perSuite.map((s) => s.split)).toEqual(['train', 'heldout', 'all']);
    const [train, heldout, all] = summary.perSuite;
    expect(train).toMatchObject({ tasks: 2, pass1: 0.5, ci95: wilson(1, 2) });
    expect(heldout).toMatchObject({ tasks: 1, pass1: 1, ci95: wilson(1, 1), tokensMedian: 35 });
    expect(all).toMatchObject({
      tasks: 3,
      pass1: 2 / 3,
      ci95: wilson(2, 3),
      costMedianUsd: 0.2,
      tokensMedian: 25,
    });
    expect(all?.costPerPassUsd).toBeCloseTo(0.6 / 2, 12);
    expect(progress.sort()).toEqual([1, 2, 3]);
  });

  it('onStart names the run and its planned attempts before any attempt; progress carries spentUsd (T9b)', async () => {
    const events: string[] = [];
    const spent: number[] = [];
    const summary = await runEvalSuiteWith(
      config,
      spec({ split: 'all' }),
      env({
        onStart: (s) => events.push(`start ${s.runId} ${s.plannedAttempts}`),
        onProgress: (p) => {
          events.push('progress');
          spent.push(p.spentUsd);
        },
      }),
    );
    expect(events[0]).toBe(`start ${summary.runId} 3`);
    expect(events.filter((e) => e === 'progress')).toHaveLength(3);
    expect(spent.at(-1)).toBeCloseTo(summary.spentUsd, 12);
    expect(spent).toEqual([...spent].sort((a, b) => a - b));
  });

  it('progress spentUsd counts every infra try, as the runner charged it (final review M2)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const spent: number[] = [];
      let t0Checks = 0;
      const run = runEvalSuiteWith(
        config,
        spec({ concurrency: 1 }),
        env({
          checker: async (_spec, ctx) => {
            const isT0 = ctx.finalText.startsWith('t0');
            if (isT0 && ++t0Checks === 1) {
              return { pass: false, score: 0, detail: 'daemon', graderCostUsd: 0.05, infra: true };
            }
            const pass = ctx.finalText.includes('PASS');
            return { pass, score: pass ? 1 : 0, detail: 'stub', graderCostUsd: 0.05, infra: false };
          },
          onProgress: (p) => spent.push(p.spentUsd),
        }),
      );
      let settled = false;
      void run.finally(() => {
        settled = true;
      });
      while (!settled) await vi.advanceTimersByTimeAsync(1_000);
      const summary = await run;
      expect(t0Checks).toBe(2);
      // Agent $0.1 + $0.2, graders 3 × $0.05: the t0 retry's first grader call counts.
      expect(summary.spentUsd).toBeCloseTo(0.45, 12);
      expect(spent.at(-1)).toBeCloseTo(summary.spentUsd, 12);
      const store = openStore();
      try {
        // Grader cost is stored per run, not per attempt: one agent turn per task.
        const agent = store.attempts(summary.runId).reduce((sum, r) => sum + r.costUsd, 0);
        expect(agent).toBeCloseTo(0.3, 12);
        expect(store.run(summary.runId)?.spentUsd).toBeCloseTo(summary.spentUsd, 12);
        expect(store.run(summary.runId)?.graderCostUsd).toBeCloseTo(0.15, 12);
      } finally {
        store.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('a refused run never calls onStart (T9b)', async () => {
    const onStart = vi.fn();
    await expect(
      runEvalSuiteWith(config, spec({ suites: ['nope'] }), env({ onStart })),
    ).rejects.toThrow();
    expect(onStart).not.toHaveBeenCalled();
  });

  it('uses the clustered bootstrap when every task has 2 attempts', async () => {
    const summary = await runEvalSuiteWith(config, spec({ attempts: 2 }), env());
    const train = summary.perSuite[0];
    expect(train?.attempts).toBe(4);
    expect(train?.pass1).toBe(0.5);
    expect(train?.passAtK).toEqual({ 1: 0.5, 2: 0.5 });
  });
});

describe('runEvalSuite — concurrency cap (D19, plan 02 F2)', () => {
  it('holds attempts to evalSuite.maxConcurrency, whatever the spec asks', async () => {
    let inFlight = 0;
    let peak = 0;
    await runEvalSuiteWith(
      { ...config, evalSuite: { maxConcurrency: 1 } },
      spec({ split: 'all', concurrency: 16 }),
      env({
        createLoop: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          return {
            loop: stubLoop(),
            dispose: async () => {
              inFlight -= 1;
            },
          };
        },
      }),
    );
    expect(peak).toBe(1);
  });
});

describe('runEvalSuite — run budget (D15) with no cost history', () => {
  it('never spends past the run budget', async () => {
    // Caps are $1 per attempt; an even budget share ($0.5/3) would admit all
    // three attempts and spend $0.60. The per-attempt cap is the bound.
    const summary = await runEvalSuiteWith(
      config,
      spec({ split: 'all', budgetUsd: 0.5, concurrency: 16 }),
      env(),
    );
    expect(summary.spentUsd).toBeLessThanOrEqual(0.5);
    expect(summary.status).toBe('invalid');
    // U9: the summary says the budget stopped it, so the notice can say so.
    expect(summary.stopReason).toBe('budget_stopped');
    const store = openStore();
    try {
      expect(JSON.parse(store.run(summary.runId)?.summaryJson ?? '{}').stopReason).toBe(
        'budget_stopped',
      );
    } finally {
      store.close();
    }
  });
});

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

describe('runEvalSuite — publishable report reads one suite (R12)', () => {
  it("plans each suite's own tasks, then asks for the public adapter fields", async () => {
    writeSuite(suitesDir, 'other', 'engineer');
    const summary = await runEvalSuiteWith(config, spec({ suites: ['demo', 'other'] }), env());
    const store = openStore();
    try {
      const run = store.run(summary.runId);
      if (!run) throw new Error('run row missing');
      const attempts = store.attempts(summary.runId);
      const result = publishableReport(run, attempts, { suiteId: 'demo' });
      // Planned tasks and infra pass for `demo` alone; a non-public suite has no adapterVersion.
      expect(result).toMatchObject({
        ok: false,
        cause: 'run fingerprint is missing field "adapterVersion"',
      });
      expect(JSON.parse(run.specJson).suiteTaskIds).toEqual({
        demo: ['engineer/demo/t0', 'engineer/demo/t1'],
        // splitOf: only t1 of suite `other` is a train task.
        other: ['engineer/other/t1'],
      });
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

describe('runEvalSuite — refusals', () => {
  it('refuses a suite whose personality is not installed (D2/D4 text)', async () => {
    writeSuite(suitesDir, 'coach', 'coach');
    const attempt = runEvalSuiteWith(config, spec({ suites: ['coach'] }), env());
    await expect(attempt).rejects.toBeInstanceOf(EthosError);
    await expect(attempt).rejects.toMatchObject({
      cause: 'personality "coach" is not installed (it is retired as a built-in)',
      action:
        'copy extensions/personalities/data/archived/coach to ~/.ethos/personalities/coach, or skip this suite',
    });
  });

  // Final review M1: a NaN budget made every `projected > budgetUsd` false, removing the cap.
  for (const budgetUsd of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
    it(`refuses budgetUsd ${budgetUsd} before any attempt`, async () => {
      const createLoop = vi.fn(env().createLoop);
      const attempt = runEvalSuiteWith(config, spec({ budgetUsd }), env({ createLoop }));
      await expect(attempt).rejects.toBeInstanceOf(EthosError);
      await expect(attempt).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(createLoop).not.toHaveBeenCalled();
    });
  }

  for (const concurrency of [0, -2, 1.5, Number.NaN]) {
    it(`refuses concurrency ${concurrency} before any attempt`, async () => {
      const createLoop = vi.fn(env().createLoop);
      const attempt = runEvalSuiteWith(config, spec({ concurrency }), env({ createLoop }));
      await expect(attempt).rejects.toBeInstanceOf(EthosError);
      await expect(attempt).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(createLoop).not.toHaveBeenCalled();
    });
  }

  it('refuses an unknown suite', async () => {
    await expect(runEvalSuiteWith(config, spec({ suites: ['nope'] }), env())).rejects.toThrow(
      /nope/,
    );
  });
});

describe('runEvalSuite — pre-flight before any paid attempt (final review I1)', () => {
  const PLACEHOLDER = `ghcr.io/ethos/eval-node24@sha256:${'f'.repeat(64)}`;

  /** Give task t0 a workspace-graded (`command`) checker, so it needs the checker sandbox. */
  function sandboxT0(image = IMAGE): void {
    const file = join(suitesDir, 'demo', 'tasks', 't0', 'task.yaml');
    const yaml = taskYaml('engineer', 'demo', 't0', 't0 PASS')
      .replace(`  image: ${IMAGE}`, `  image: ${image}`)
      .replace(
        `  kind: answer\n  run: '{"match":"contains","expected":"PASS"}'`,
        '  kind: command\n  run: sh checker/check.sh',
      );
    writeFileSync(file, yaml);
  }

  function noDocker(): EvalSuiteEnv['sandbox'] {
    return async () => ({
      run: async () => ({ exitCode: 1, stdout: '', stderr: 'Docker not available' }),
      isAvailable: () => false,
    });
  }

  it('refuses when Docker is down and a planned task needs the checker sandbox', async () => {
    sandboxT0();
    const createLoop = vi.fn(env().createLoop);
    const checker = vi.fn(env().checker);
    const onStart = vi.fn();
    const attempt = runEvalSuiteWith(
      config,
      spec(),
      env({ sandbox: noDocker(), createLoop, checker, onStart }),
    );
    await expect(attempt).rejects.toBeInstanceOf(EthosError);
    await expect(attempt).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      cause: EVAL_DOCKER_UNAVAILABLE.cause,
      action: EVAL_DOCKER_UNAVAILABLE.action,
    });
    expect(createLoop).not.toHaveBeenCalled();
    expect(checker).not.toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
    expect(existsSync(evalsDbPath(dataDir))).toBe(false);
  });

  it('runs without Docker when no planned task needs the checker sandbox', async () => {
    const summary = await runEvalSuiteWith(config, spec(), env({ sandbox: noDocker() }));
    expect(summary.status).toBe('completed');
  });

  it('refuses a planned sandboxed task on the unpublished placeholder digest, before probing Docker', async () => {
    sandboxT0(PLACEHOLDER);
    const sandbox = vi.fn(env().sandbox);
    const createLoop = vi.fn(env().createLoop);
    const checker = vi.fn(env().checker);
    const attempt = runEvalSuiteWith(config, spec(), env({ sandbox, createLoop, checker }));
    await expect(attempt).rejects.toBeInstanceOf(EthosError);
    await expect(attempt).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      cause: expect.stringContaining('engineer/demo/t0'),
    });
    expect(sandbox).not.toHaveBeenCalled();
    expect(createLoop).not.toHaveBeenCalled();
    expect(checker).not.toHaveBeenCalled();
  });
});

describe('runEvalSuite — fingerprint (D13)', () => {
  it('is stable across identical runs and changes with the model', async () => {
    const a: RunSummary = await runEvalSuiteWith(config, spec(), env());
    const b: RunSummary = await runEvalSuiteWith(config, spec(), env());
    expect(a.runId).not.toBe(b.runId);
    expect(b.fingerprintKey).toBe(a.fingerprintKey);

    const c = await runEvalSuiteWith({ ...config, model: 'model-b' }, spec(), env());
    expect(c.fingerprintKey).not.toBe(a.fingerprintKey);
    const d = await runEvalSuiteWith(config, spec({ modelOverride: 'model-b' }), env());
    expect(d.fingerprintKey).toBe(c.fingerprintKey);
  });
});

describe('runEvalSuite — store lifecycle', () => {
  it('closes the store when the run throws', async () => {
    const close = vi.spyOn(SQLiteEvalStore.prototype, 'close');
    vi.spyOn(SQLiteEvalStore.prototype, 'recordAttempt').mockImplementation(() => {
      throw new Error('disk gone');
    });
    await expect(runEvalSuiteWith(config, spec(), env())).rejects.toThrow('disk gone');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('has closed its store and disposed every loop when it resolves', async () => {
    const close = vi.spyOn(SQLiteEvalStore.prototype, 'close');
    let created = 0;
    let disposed = 0;
    const summary = await runEvalSuiteWith(
      config,
      spec(),
      env({
        createLoop: async () => {
          created += 1;
          return {
            loop: stubLoop(),
            dispose: async () => {
              disposed += 1;
            },
          };
        },
      }),
    );
    expect(summary.status).toBe('completed');
    expect(close).toHaveBeenCalledTimes(1);
    expect(created).toBe(2);
    expect(disposed).toBe(created);
  });
});

describe('runEvalSuite — eval homes (D5, --keep-homes)', () => {
  const attemptDirs = (runId: string): string[] => {
    const runDir = join(dataDir, 'evals', 'homes', runId);
    return existsSync(runDir) ? readdirSync(runDir) : [];
  };

  it('removes every attempt home by default', async () => {
    const summary = await runEvalSuiteWith(config, spec(), env());
    expect(attemptDirs(summary.runId)).toEqual([]);
  });

  it('keeps train homes and deletes held-out homes (U17, D8)', async () => {
    const summary = await runEvalSuiteWith(
      config,
      spec({ split: 'all' }),
      env({ keepHomes: true }),
    );
    const kept = attemptDirs(summary.runId).sort();
    expect(kept).toEqual([
      `${summary.runId}--engineer--demo--t0--1`,
      `${summary.runId}--engineer--demo--t1--1`,
    ]);
  });
});
