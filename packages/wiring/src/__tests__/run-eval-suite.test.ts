// `runEvalSuite` composition (plan 02, C4/C5 + Interfaces): suite resolution,
// the personality gate, the D13 fingerprint, the store as the runner's sink,
// and the D9 run summary. Driven with stub loops and checkers (no Docker, no
// provider) over a real `FsStorage` tree and a real `evals.db`.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, AgentLoop, RunOptions } from '@ethosagent/core';
import { type RunSpec, type RunSummary, type SuiteScore, splitOf } from '@ethosagent/eval-harness';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import { FsStorage } from '@ethosagent/storage-fs';
import { EthosError } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EvalSuiteEnv, runEvalSuiteWith } from '../eval-suite';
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

function taskYaml(personality: string, slug: string, prompt: string): string {
  return [
    'schemaVersion: 1',
    `id: ${personality}/demo/${slug}`,
    `personality: ${personality}`,
    'category: demo',
    'difficulty: easy',
    'input:',
    `  prompt: "${prompt}"`,
    'env:',
    `  image: ${IMAGE}`,
    '  network: none',
    '  memoryMb: 512',
    '  cpu: 1',
    '  timeoutSec: 60',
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

function writeSuite(dir: string, suiteId: string, personality: string): void {
  const suiteRoot = join(dir, suiteId);
  mkdirSync(suiteRoot, { recursive: true });
  writeFileSync(
    join(suiteRoot, 'suite.yaml'),
    [
      `id: ${suiteId}`,
      `personality: ${personality}`,
      'version: "3"',
      'categories: [demo]',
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
      taskYaml(personality, t.slug, `${t.slug} ${t.verdict}`),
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

  it('uses the clustered bootstrap when every task has 2 attempts', async () => {
    const summary = await runEvalSuiteWith(config, spec({ attempts: 2 }), env());
    const train = summary.perSuite[0];
    expect(train?.attempts).toBe(4);
    expect(train?.pass1).toBe(0.5);
    expect(train?.passAtK).toEqual({ 1: 0.5, 2: 0.5 });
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

  it('refuses a sample until the sampler exists', async () => {
    await expect(
      runEvalSuiteWith(config, spec({ sample: { perPersonality: 1, seed: 's' } }), env()),
    ).rejects.toBeInstanceOf(EthosError);
  });

  it('refuses an unknown suite', async () => {
    await expect(runEvalSuiteWith(config, spec({ suites: ['nope'] }), env())).rejects.toThrow(
      /nope/,
    );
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
});
