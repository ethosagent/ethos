import type { LoadedTask } from '../suite/loader';
import type { EvalTask } from '../suite/schema';
import type { AttemptRow, EvalResultSink, ResolvedRunSpec, RunFinish } from '../suite-runner';
import { StubStorage } from './stub-storage';

export const DIGEST =
  'ghcr.io/ethos/eval@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

export function manifest(overrides: Partial<EvalTask> = {}): EvalTask {
  return {
    schemaVersion: 1,
    id: 'engineer/bugfix/t1',
    personality: 'engineer',
    category: 'bugfix',
    difficulty: 'medium',
    input: { prompt: 'fix it' },
    env: {
      image: DIGEST,
      network: 'none',
      memoryMb: 512,
      cpu: 1,
      timeoutSec: 600,
    },
    checker: { kind: 'answer', run: '{"match":"contains","expected":"ok"}' },
    budget: { maxCostUsd: 1, maxToolCalls: 10 },
    source: { kind: 'authored' },
    ...overrides,
  };
}

export function loadedTask(overrides: Partial<EvalTask> = {}): LoadedTask {
  const m = manifest(overrides);
  return {
    manifest: m,
    dir: '/suite/tasks/t1',
    split: 'train',
    hasChecker: true,
    hasSolution: false,
    taskYaml: '',
  };
}

export function baseSpec(
  attempts: ResolvedRunSpec['attempts'],
  overrides: Partial<ResolvedRunSpec> = {},
): ResolvedRunSpec {
  return {
    runId: 'run-1',
    runSeed: 'seed-a',
    trigger: 'cli',
    budgetUsd: 100,
    concurrency: 4,
    plannedAttempts: attempts.length,
    p90CostPerTask: 0.5,
    attempts,
    storage: new StubStorage(),
    runDir: '/runs/run-1',
    personalitySnap: { files: new Map([['personalities/engineer/SOUL.md', 'soul']]), hash: 'h1' },
    agentModel: 'test-model',
    sandbox: {
      run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      isAvailable: () => true,
    },
    ...overrides,
  };
}

export function recordingSink(): {
  sink: EvalResultSink;
  rows: AttemptRow[];
  getFinish: () => RunFinish | null;
} {
  const rows: AttemptRow[] = [];
  let finish: RunFinish | null = null;
  const sink: EvalResultSink = {
    startRun: () => {},
    recordAttempt: (row) => {
      rows.push(row);
    },
    finishRun: (_runId, fin) => {
      finish = fin;
    },
  };
  return { sink, rows, getFinish: () => finish };
}
