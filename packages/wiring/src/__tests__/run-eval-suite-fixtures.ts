// `runEvalSuite` composition (plan 02, C4/C5 + Interfaces): suite resolution,
// the personality gate, the D13 fingerprint, the store as the runner's sink,
// and the D9 run summary. Driven with stub loops and checkers (no Docker, no
// provider) over a real `FsStorage` tree and a real `evals.db`.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, AgentLoop, RunOptions } from '@ethosagent/core';
import type { RunSpec } from '@ethosagent/eval-harness';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import { FsStorage } from '@ethosagent/storage-fs';
import { vi } from 'vitest';
import type { EvalSuiteEnv } from '../eval-run';
import type { WiringConfig } from '../index';

/** Wilson 95% closed form (D9), independent of the harness implementation. */
export function wilson(passed: number, n: number): [number, number] {
  const z = 1.96;
  const p = passed / n;
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return [Math.max(0, (center - margin) / denom), Math.min(1, (center + margin) / denom)];
}

export const IMAGE = `ghcr.io/ethos/eval-node24@sha256:${'a'.repeat(64)}`;

// splitOf: t0 and t1 are train, t4 is held-out (pinned below).
export const TASKS = [
  { slug: 't0', verdict: 'PASS', cost: 0.1, input: 10 },
  { slug: 't1', verdict: 'FAIL', cost: 0.2, input: 20 },
  { slug: 't4', verdict: 'PASS', cost: 0.3, input: 30 },
] as const;

export let root: string;

export let dataDir: string;

export let suitesDir: string;

export let runCounter = 0;

export function taskYaml(
  personality: string,
  category: string,
  slug: string,
  prompt: string,
): string {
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

export function writeSuite(dir: string, suiteId: string, personality: string, version = '3'): void {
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

export function stubLoop(): AgentLoop {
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

export function env(overrides: Partial<EvalSuiteEnv> = {}): EvalSuiteEnv {
  return {
    storage: new FsStorage(),
    dataDir,
    builtinSuitesDir: suitesDir,
    sandbox: async () => ({
      run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      isAvailable: () => true,
      contextEndpoint: async () => ({
        exitCode: 0,
        stdout: 'unix:///var/run/docker.sock\n',
        stderr: '',
      }),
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

export const config: WiringConfig = { provider: 'anthropic', model: 'model-a', apiKey: 'k' };

export function spec(overrides: Partial<RunSpec> = {}): RunSpec {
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

export function openStore(): SQLiteEvalStore {
  return new SQLiteEvalStore(evalsDbPath(dataDir));
}

export function fixtureBeforeEach() {
  root = mkdtempSync(join(tmpdir(), 'run-eval-suite-'));
  dataDir = join(root, 'home');
  suitesDir = join(root, 'suites');
  mkdirSync(dataDir, { recursive: true });
  // `engineer` is a live built-in, so the registry knows it without an install.
  writeSuite(suitesDir, 'demo', 'engineer');
}

export function fixtureAfterEach() {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
}
