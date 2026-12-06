// `runEvalSuite` composition (plan 02, C4/C5 + Interfaces): suite resolution,
// the personality gate, the D13 fingerprint, the store as the runner's sink,
// and the D9 run summary. Driven with stub loops and checkers (no Docker, no
// provider) over a real `FsStorage` tree and a real `evals.db`.

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunSummary } from '@ethosagent/eval-harness';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import { EthosError } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVAL_DOCKER_UNAVAILABLE } from '../eval-docker-unavailable';
import { type EvalSuiteEnv, runEvalSuiteWith } from '../eval-run';
import {
  config,
  dataDir,
  env,
  fixtureAfterEach,
  fixtureBeforeEach,
  IMAGE,
  spec,
  stubLoop,
  suitesDir,
  taskYaml,
  writeSuite,
} from './run-eval-suite-fixtures';

beforeEach(fixtureBeforeEach);
afterEach(fixtureAfterEach);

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
      contextEndpoint: async () => ({ exitCode: 1, stdout: '', stderr: 'Docker not available' }),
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
