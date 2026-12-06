// plan 02 G1 (T9b, U25): `EvalSuiteService` starts, watches and cancels a web
// run. The runner is a stub standing in for wiring's `runEvalSuite` (same
// signature); the store is a real temporary `evals.db`, so the U14 preview and
// the "no alert row" rule run over real rows.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EthosConfig } from '@ethosagent/config';
import { FsStorage } from '@ethosagent/storage-fs';
import { EthosError } from '@ethosagent/types';
import {
  EvalSuiteProgressOutputSchema,
  EvalSuiteRunStateOutputSchema,
} from '@ethosagent/web-contracts';
import {
  EVAL_DOCKER_UNAVAILABLE,
  evalsDbPath,
  type RunEvalSuiteDeps,
  type RunSpec,
  type RunSummary,
  SQLiteEvalStore,
} from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EvalSuiteRunDeps, EvalSuiteService } from '../../services/eval-suite.service';
import { HOUR, NOW, SUITE, seedRun, tasks } from '../fixtures/eval-store-seed';

const config: EthosConfig = {
  provider: 'anthropic',
  model: 'm',
  apiKey: 'sk',
  personality: 'engineer',
  evalSuite: { suites: [SUITE], nightly: { budgetUsd: 2.5 } },
};

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'eval-suite-run-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

/** A run the test drives by hand: start it, report progress, finish or fail it. */
function controllableRunner() {
  const calls: Array<{ spec: RunSpec; deps: RunEvalSuiteDeps & { ethosVersion: string } }> = [];
  let settle: { resolve: (s: RunSummary) => void; reject: (e: unknown) => void } | undefined;
  const runEvalSuite = vi.fn(
    (_config: EthosConfig, spec: RunSpec, deps: RunEvalSuiteDeps & { ethosVersion: string }) => {
      calls.push({ spec, deps });
      deps.onStart?.({ runId: 'a1', plannedAttempts: 10 });
      return new Promise<RunSummary>((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
  );
  return {
    runEvalSuite,
    calls,
    progress(completedAttempts: number, spentUsd: number) {
      calls[0]?.deps.onProgress?.({
        runId: 'a1',
        plannedAttempts: 10,
        completedAttempts,
        spentUsd,
        taskId: 't',
        outcome: 'pass',
      });
    },
    finish(summary: Partial<RunSummary> = {}) {
      settle?.resolve({
        runId: 'a1',
        status: 'completed',
        fingerprintKey: 'k',
        perSuite: [],
        spentUsd: 1.5,
        infraErrorRate: 0,
        ...summary,
      });
    },
    fail(err: unknown) {
      settle?.reject(err);
    },
  };
}

function service(run: Partial<EvalSuiteRunDeps> & Pick<EvalSuiteRunDeps, 'runEvalSuite'>) {
  return new EvalSuiteService({
    dataDir,
    storage: new FsStorage(),
    now: () => NOW,
    listSuites: async () => [],
    run: {
      loadConfig: async () => config,
      importPublicSuite: async () => {
        throw new Error('unused');
      },
      dockerAvailable: async () => true,
      ethosVersion: '9.9.9',
      ...run,
    },
  });
}

/** Lets the run's settle handlers (and the store reads after them) complete. */
async function until(svc: EvalSuiteService, state: string) {
  for (let i = 0; i < 50; i++) {
    const { progress } = svc.progress({ runId: 'a1' });
    if (progress?.state === state) return progress;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`run never reached ${state}`);
}

describe('EvalSuiteService.start → progress → finish', () => {
  it('starts with the CLI defaults and trigger api, reports progress, then the result', async () => {
    const r = controllableRunner();
    const svc = service({ runEvalSuite: r.runEvalSuite });
    expect(await svc.start({ suites: 'all', split: 'all' })).toEqual({ runId: 'a1' });

    // The CLI's spec builder: all = evalSuite.suites, nightly budget, min(4, maxConcurrency).
    expect(r.calls[0]?.spec).toEqual({
      suites: [SUITE],
      split: 'all',
      attempts: 1,
      budgetUsd: 2.5,
      concurrency: 4,
      trigger: 'api',
    });
    expect(r.calls[0]?.deps.ethosVersion).toBe('9.9.9');
    expect(r.calls[0]?.deps).not.toHaveProperty('keepHomes');

    r.progress(4, 0.8);
    const running = svc.progress({ runId: 'a1' });
    expect(EvalSuiteProgressOutputSchema.safeParse(running).success).toBe(true);
    expect(running.progress).toMatchObject({
      state: 'running',
      plannedAttempts: 10,
      completedAttempts: 4,
      spentUsd: 0.8,
      result: null,
    });
    expect((await svc.runState()).active?.runId).toBe('a1');

    r.finish({ spentUsd: 1.5 });
    const done = await until(svc, 'finished');
    expect(done).toMatchObject({ spentUsd: 1.5, error: null, finishedAt: NOW });
    expect(done.result).toEqual({ run: null, invalid: false, comparison: [] });
    expect((await svc.runState()).active).toBeNull();
  });

  it("passes the service's dataDir to the runner, so the run lands where the reads look (G1b review)", async () => {
    const r = controllableRunner();
    await service({ runEvalSuite: r.runEvalSuite }).start({ suites: [SUITE], split: 'all' });
    expect(r.calls[0]?.deps.dataDir).toBe(dataDir);
  });

  it('carries every option the dialog sets, and a sample with the CLI seed', async () => {
    const r = controllableRunner();
    await service({ runEvalSuite: r.runEvalSuite }).start({
      suites: [SUITE, SUITE],
      split: 'heldout',
      sample: 3,
      attempts: 2,
      budgetUsd: 0.75,
      concurrency: 2,
    });
    expect(r.calls[0]?.spec).toEqual({
      suites: [SUITE],
      split: 'heldout',
      sample: { perPersonality: 3, seed: 'ethos-eval-cli-v1' },
      attempts: 2,
      budgetUsd: 0.75,
      concurrency: 2,
      trigger: 'api',
    });
  });

  it('trigger api writes no alert row; the result carries the U14 preview instead', async () => {
    const store = new SQLiteEvalStore(evalsDbPath(dataDir));
    try {
      seedRun(store, {
        runId: 'w1',
        trigger: 'weekly',
        startedAt: NOW - HOUR,
        outcomes: tasks(10, 0),
      });
      const r = controllableRunner();
      const svc = service({ runEvalSuite: r.runEvalSuite });
      await svc.start({ suites: [SUITE], split: 'all' });
      // What the real runner records for an api run: the rows, and no analyzeRun alert (R17).
      seedRun(store, { runId: 'a1', trigger: 'api', startedAt: NOW, outcomes: tasks(10, 2) });
      r.finish();
      const done = await until(svc, 'finished');
      expect(done.result?.run).toMatchObject({ runId: 'a1', trigger: 'api', alerts: [] });
      expect(done.result?.comparison).toEqual([
        expect.objectContaining({
          suiteId: SUITE,
          severity: 'hard',
          verdict: 'would alert (hard)',
        }),
      ]);
      expect(store.alerts('a1')).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('marks an invalid run (the CLI exit-2 rule)', async () => {
    const r = controllableRunner();
    const svc = service({ runEvalSuite: r.runEvalSuite });
    await svc.start({ suites: [SUITE], split: 'all' });
    r.finish({ status: 'invalid' });
    expect((await until(svc, 'finished')).result?.invalid).toBe(true);
  });
});

describe('EvalSuiteService refusals', () => {
  it('a second start while a run is active is refused with the run id', async () => {
    const r = controllableRunner();
    const svc = service({ runEvalSuite: r.runEvalSuite });
    await svc.start({ suites: [SUITE], split: 'all' });
    const second = svc.start({ suites: [SUITE], split: 'all' });
    await expect(second).rejects.toBeInstanceOf(EthosError);
    await expect(second).rejects.toMatchObject({
      code: 'JOB_DUPLICATE',
      cause: 'an eval run is already in progress (run a1)',
    });
    expect(r.runEvalSuite).toHaveBeenCalledTimes(1);
    r.finish();
    await until(svc, 'finished');
    await expect(svc.start({ suites: [SUITE], split: 'all' })).resolves.toEqual({ runId: 'a1' });
  });

  it('two starts in the same tick: only one reaches the runner', async () => {
    const r = controllableRunner();
    const svc = service({ runEvalSuite: r.runEvalSuite });
    const results = await Promise.allSettled([
      svc.start({ suites: [SUITE], split: 'all' }),
      svc.start({ suites: [SUITE], split: 'all' }),
    ]);
    expect(results.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(r.runEvalSuite).toHaveBeenCalledTimes(1);
  });

  it('Docker down: refused with the shared cause and action; the runner is never called', async () => {
    const r = controllableRunner();
    const svc = service({ runEvalSuite: r.runEvalSuite, dockerAvailable: async () => false });
    await expect(svc.start({ suites: [SUITE], split: 'all' })).rejects.toMatchObject({
      cause: EVAL_DOCKER_UNAVAILABLE.cause,
      action: EVAL_DOCKER_UNAVAILABLE.action,
    });
    expect(r.runEvalSuite).not.toHaveBeenCalled();
    const state = await svc.runState();
    expect(EvalSuiteRunStateOutputSchema.safeParse(state).success).toBe(true);
    expect(state.docker).toEqual({ available: false, ...EVAL_DOCKER_UNAVAILABLE });
    // A refused start leaves no run behind: the next start may go.
    await expect(svc.start({ suites: [SUITE], split: 'all' })).rejects.toMatchObject({
      cause: EVAL_DOCKER_UNAVAILABLE.cause,
    });
  });

  it('a spec the runner refuses before starting rejects start and leaves no active run', async () => {
    const svc = service({
      runEvalSuite: vi.fn(async () => {
        throw new EthosError({ code: 'INVALID_INPUT', cause: 'unknown suite nope', action: 'x' });
      }),
    });
    await expect(svc.start({ suites: ['nope'], split: 'all' })).rejects.toMatchObject({
      cause: 'unknown suite nope',
    });
    expect((await svc.runState()).active).toBeNull();
  });

  it('no config.yaml: refused', async () => {
    const r = controllableRunner();
    const svc = service({ runEvalSuite: r.runEvalSuite, loadConfig: async () => null });
    await expect(svc.start({ suites: 'all', split: 'all' })).rejects.toMatchObject({
      code: 'CONFIG_MISSING',
    });
  });
});

describe('EvalSuiteService.cancel', () => {
  it('aborts the signal the runner got; a run the runner ends as failed reads cancelled', async () => {
    const r = controllableRunner();
    const svc = service({ runEvalSuite: r.runEvalSuite });
    await svc.start({ suites: [SUITE], split: 'all' });
    const signal = r.calls[0]?.deps.signal;
    expect(signal?.aborted).toBe(false);
    const out = svc.cancel({ runId: 'a1' });
    expect(out.progress).toMatchObject({ state: 'running', cancelRequested: true });
    expect(signal?.aborted).toBe(true);
    // SuiteRunner records a caller abort as status failed (suite-runner.ts `callerAborted`).
    r.finish({ status: 'failed' });
    const done = await until(svc, 'cancelled');
    expect(done.result?.invalid).toBe(true);
    expect(svc.cancel({ runId: 'zzz' })).toEqual({ progress: null });
  });
});

describe('EvalSuiteService when the run throws', () => {
  it('never leaves an unhandled rejection; the run ends in error and frees the slot', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const onError = vi.fn();
    try {
      const r = controllableRunner();
      const svc = service({ runEvalSuite: r.runEvalSuite, onError });
      await svc.start({ suites: [SUITE], split: 'all' });
      r.fail(new Error('disk gone /secret/path'));
      const done = await until(svc, 'error');
      // A raw error's message stays in the server log; the browser gets a fixed text.
      expect(done.error).toEqual({
        cause: 'The eval run stopped with an internal error.',
        action: 'See the ethos serve log for the error.',
      });
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'disk gone /secret/path' }),
      );
      await new Promise((res) => setTimeout(res, 20));
      expect(unhandled).not.toHaveBeenCalled();
      expect((await svc.runState()).active).toBeNull();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('an EthosError thrown mid-run keeps its cause and action', async () => {
    const r = controllableRunner();
    const svc = service({ runEvalSuite: r.runEvalSuite });
    await svc.start({ suites: [SUITE], split: 'all' });
    r.fail(
      new EthosError({ code: 'INVALID_INPUT', cause: 'no train task', action: 'pick a split' }),
    );
    expect((await until(svc, 'error')).error).toEqual({
      cause: 'no train task',
      action: 'pick a split',
    });
  });
});

describe('EvalSuiteService.runState', () => {
  it('the CLI defaults from config, Docker up, no active run', async () => {
    const state = await service({ runEvalSuite: controllableRunner().runEvalSuite }).runState();
    expect(state).toEqual({
      defaults: {
        suites: [SUITE],
        split: 'all',
        attempts: 1,
        budgetUsd: 2.5,
        concurrency: 4,
        maxConcurrency: 16,
        sampleSeed: 'ethos-eval-cli-v1',
      },
      docker: { available: true, cause: null, action: null },
      active: null,
    });
  });
});
