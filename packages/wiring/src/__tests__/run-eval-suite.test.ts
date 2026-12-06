import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishableReport, type SuiteScore, splitOf } from '@ethosagent/eval-harness';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publicRunActive } from '../eval-public-runs';
import { runEvalSuiteWith } from '../eval-run';
import { publicCacheDir, writeImportedPublicSuite } from './eval-public-fixtures';
import {
  config,
  dataDir,
  env,
  fixtureAfterEach,
  fixtureBeforeEach,
  IMAGE,
  openStore,
  spec,
  stubLoop,
  suitesDir,
  TASKS,
  wilson,
  writeSuite,
} from './run-eval-suite-fixtures';

beforeEach(fixtureBeforeEach);
afterEach(fixtureAfterEach);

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

describe('runEvalSuite — a public suite is batch graded (plan 02b D7)', () => {
  it('collects each patch, grades once with the harness and scores pass@1 with a CI', async () => {
    const ids = writeImportedPublicSuite(dataDir, 2);
    writeFileSync(join(publicCacheDir(dataDir), 'harness-dataset.json'), '[]');
    const harnessCalls: string[][] = [];
    const activeDuringRun: boolean[] = [];
    const sandbox = {
      isAvailable: () => true,
      contextEndpoint: async () => ({
        exitCode: 0,
        stdout: 'unix:///var/run/docker.sock',
        stderr: '',
      }),
      run: async (_image: string, cmd: string[], opts: { workdir?: string } = {}) => {
        if (cmd[0] === 'bash') return { exitCode: 0, stdout: 'diff --git a/x b/x', stderr: '' };
        harnessCalls.push(cmd);
        activeDuringRun.push(publicRunActive('swebench-verified'));
        const runId = cmd[cmd.indexOf('--run_id') + 1];
        writeFileSync(
          join(opts.workdir ?? '', `model-a.${runId}.json`),
          JSON.stringify({ resolved_ids: ['proj__proj-1'], unresolved_ids: ['proj__proj-2'] }),
        );
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    const summary = await runEvalSuiteWith(
      { ...config, evalSuite: { public: { swebenchVerified: { allowDockerSocket: true } } } },
      spec({ suites: ['swebench-verified'], split: 'all' }),
      env({
        sandbox: async () => sandbox,
        platform: 'darwin',
        harnessContainers: {
          listContainerNames: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
          removeContainer: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        },
        harnessImage: `ethosagent/eval-swebench-harness@sha256:${'1'.repeat(64)}`,
        workspaceDocker: {
          createContainer: async () => ({ exitCode: 0, stdout: 'cid' }),
          cpOut: async (_c, _src, dest, allowedRoot) => {
            expect(dest.startsWith(`${allowedRoot}/`)).toBe(true);
            mkdirSync(join(dest, '.git'), { recursive: true });
            return { exitCode: 0, stdout: '' };
          },
          removeContainer: async () => ({ exitCode: 0, stdout: '' }),
        },
      }),
    );
    expect(harnessCalls).toHaveLength(1);
    // A re-import is refused while grading reads harness-dataset.json, and allowed after.
    expect(activeDuringRun).toEqual([true]);
    expect(publicRunActive('swebench-verified')).toBe(false);
    expect(summary.status).toBe('completed');
    const heldout = summary.perSuite.find((s) => s.split === 'heldout');
    expect(heldout).toMatchObject({
      suiteId: 'swebench-verified',
      attempts: 2,
      pass1: 0.5,
      ci95: wilson(1, 2),
    });
    const store = openStore();
    try {
      const rows = store.attempts(summary.runId);
      expect(Object.fromEntries(rows.map((r) => [r.taskId, r.outcome]))).toEqual({
        [ids[0] as string]: 'pass',
        [ids[1] as string]: 'fail',
      });
    } finally {
      store.close();
    }
    // D10: the grading dir is gone after grading.
    expect(existsSync(join(dataDir, 'evals', 'homes', summary.runId, 'grading'))).toBe(false);
  });
});
