import { createHash } from 'node:crypto';
import { runPool } from '@ethosagent/batch-runner';
import type { AgentEvent, AgentLoop } from '@ethosagent/core';
import { answerSuffix } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckerResult } from '../checkers';
import type { LoadedTask } from '../suite/loader';
import type { EvalTask } from '../suite/schema';
import {
  type AttemptRow,
  attemptSeedUint32,
  type EvalResultSink,
  type ResolvedRunSpec,
  type RunFinish,
  SuiteRunner,
} from '../suite-runner';

const DIGEST =
  'ghcr.io/ethos/eval@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

function manifest(overrides: Partial<EvalTask> = {}): EvalTask {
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

function loadedTask(overrides: Partial<EvalTask> = {}): LoadedTask {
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

function baseSpec(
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
    storage: {
      mkdir: async () => {},
      exists: async () => false,
      listEntries: async () => [],
      read: async () => null,
      readBytes: async () => null,
      write: async () => {},
      append: async () => {},
      remove: async () => {},
      list: async () => [],
      mtime: async () => null,
    },
    runDir: '/runs/run-1',
    personalitySnap: { files: new Map([['personalities/engineer/SOUL.md', 'soul']]), hash: 'h1' },
    agentModel: 'test-model',
    sandbox: {
      run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      isAvailable: async () => true,
    },
    ...overrides,
  };
}

function recordingSink(): {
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

describe('SuiteRunner budgets', () => {
  it('aborts a per-attempt overspend with budget_exceeded', async () => {
    const { sink, rows } = recordingSink();
    let runOptions: Record<string, unknown> | undefined;
    const loop: AgentLoop = {
      run: async function* (_prompt, opts) {
        runOptions = opts as Record<string, unknown>;
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 2,
        } satisfies AgentEvent;
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {},
      }),
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker: async () => ({ pass: true, score: 1, detail: 'ok', graderCostUsd: 0, infra: false }),
    });

    const spec = baseSpec([
      {
        attemptId: 'a1',
        task: loadedTask({ budget: { maxCostUsd: 0.5, maxToolCalls: 10 } }),
        suiteId: 'engineer',
        attempt: 1,
      },
    ]);
    await runner.run(spec);
    expect(runOptions?.abortSignal).toBeInstanceOf(AbortSignal);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('budget_exceeded');
  });

  it('stops new starts at run budget and marks under-80% budget_stopped invalid', async () => {
    const { sink, rows } = recordingSink();
    const loop: AgentLoop = {
      run: async function* () {
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.6,
        } satisfies AgentEvent;
        yield { type: 'done', text: 'x', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const checker = async (): Promise<CheckerResult> => ({
      pass: true,
      score: 1,
      detail: 'ok',
      graderCostUsd: 0,
      infra: false,
    });

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {},
      }),
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker,
    });

    const attempts = Array.from({ length: 5 }, (_, i) => ({
      attemptId: `a${i}`,
      task: loadedTask(),
      suiteId: 'engineer',
      attempt: 1,
    }));
    const spec = baseSpec(attempts, { budgetUsd: 1.2, p90CostPerTask: 0.6, plannedAttempts: 5 });
    const summary = await runner.run(spec);
    expect(summary.status).toBe('invalid');
    expect(summary.stopReason).toBe('budget_stopped');
    expect(rows.length).toBeLessThan(5);
    expect(summary.completedAttempts / summary.plannedAttempts).toBeLessThan(0.8);
  });
});

describe('SuiteRunner infra retries', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('records one pass with infraRetries 2 after two infra failures', async () => {
    const { sink, rows, getFinish } = recordingSink();
    let checkerCalls = 0;
    const loop: AgentLoop = {
      run: async function* () {
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {},
      }),
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker: async () => {
        checkerCalls++;
        if (checkerCalls < 3) {
          return { pass: false, score: 0, detail: 'daemon', graderCostUsd: 0, infra: true };
        }
        return { pass: true, score: 1, detail: 'ok', graderCostUsd: 0, infra: false };
      },
    });

    const spec = baseSpec([
      { attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 },
    ]);
    const runP = runner.run(spec);
    await vi.runAllTimersAsync();
    await runP;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('pass');
    expect(rows[0]?.infraRetries).toBe(2);
  });

  it('records infra_error after three infra failures', async () => {
    const { sink, rows } = recordingSink();
    const loop: AgentLoop = {
      run: async function* () {
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {},
      }),
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker: async () => ({
        pass: false,
        score: 0,
        detail: 'daemon down',
        graderCostUsd: 0,
        infra: true,
      }),
    });

    const spec = baseSpec([
      { attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 },
    ]);
    const runP = runner.run(spec);
    await vi.runAllTimersAsync();
    await runP;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('infra_error');
    expect(rows[0]?.infraRetries).toBe(2);
  });

  it('marks the run invalid when infra errors exceed 5%', async () => {
    const { sink, rows, getFinish } = recordingSink();
    const loop: AgentLoop = {
      run: async function* () {
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {},
      }),
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker: async () => ({
        pass: false,
        score: 0,
        detail: 'daemon',
        graderCostUsd: 0,
        infra: true,
      }),
    });

    const attempts = Array.from({ length: 10 }, (_, i) => ({
      attemptId: `a${i}`,
      task: loadedTask({ id: `engineer/bugfix/t${i}` }),
      suiteId: 'engineer',
      attempt: 1,
    }));
    const spec = baseSpec(attempts, { plannedAttempts: 10 });
    const runP = runner.run(spec);
    await vi.runAllTimersAsync();
    await runP;
    const infra = rows.filter((r) => r.outcome === 'infra_error').length;
    expect(infra).toBeGreaterThan(0);
    expect(getFinish()).toMatchObject({ status: 'invalid' });
  });
});

describe('SuiteRunner timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('records timeout when env.timeoutSec fires', async () => {
    const { sink, rows } = recordingSink();
    const loop: AgentLoop = {
      run: async function* (_prompt, opts) {
        const signal = (opts as { abortSignal?: AbortSignal }).abortSignal;
        await new Promise<void>((resolve, reject) => {
          if (!signal) {
            resolve();
            return;
          }
          if (signal.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const onAbort = (): void => {
            signal.removeEventListener('abort', onAbort);
            reject(new DOMException('Aborted', 'AbortError'));
          };
          signal.addEventListener('abort', onAbort);
        });
        yield { type: 'done', text: 'late', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {},
      }),
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker: async () => ({
        pass: true,
        score: 1,
        detail: 'ok',
        graderCostUsd: 0,
        infra: false,
      }),
    });

    const spec = baseSpec([
      {
        attemptId: 'a1',
        task: loadedTask({ env: { ...manifest().env, timeoutSec: 2 } }),
        suiteId: 'engineer',
        attempt: 1,
      },
    ]);
    const runP = runner.run(spec);
    await vi.advanceTimersByTimeAsync(2001);
    await runP;
    expect(rows[0]?.outcome).toBe('timeout');
  });
});

describe('SuiteRunner seeds', () => {
  it('derives identical uint32 seeds from runSeed, taskId, and attempt', () => {
    const a = attemptSeedUint32('run-seed', 'engineer/bugfix/t1', 2);
    const b = attemptSeedUint32('run-seed', 'engineer/bugfix/t1', 2);
    expect(a).toBe(b);
    const expected = createHash('sha256')
      .update('run-seed')
      .update('\0')
      .update('engineer/bugfix/t1')
      .update('\0')
      .update('2')
      .digest()
      .readUInt32BE(0);
    expect(a).toBe(expected);
    expect(attemptSeedUint32('run-seed', 'engineer/bugfix/t1', 3)).not.toBe(a);
  });
});

describe('SuiteRunner drain', () => {
  it('still drains events after done', async () => {
    const { sink, rows } = recordingSink();
    const seen: string[] = [];
    const loop: AgentLoop = {
      run: async function* () {
        yield { type: 'done', text: 'base', turnCount: 1 } satisfies AgentEvent;
        yield { type: 'text_delta', text: 'tail' } satisfies AgentEvent;
        seen.push('drained');
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {},
      }),
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker: async () => ({
        pass: true,
        score: 1,
        detail: 'ok',
        graderCostUsd: 0,
        infra: false,
      }),
    });

    const spec = baseSpec([
      { attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 },
    ]);
    await runner.run(spec);
    expect(seen).toEqual(['drained']);
    expect(rows[0]?.outcome).toBe('pass');
    const text = rows[0]?.finalText ?? '';
    expect(text).toContain('base');
    expect(text).toContain('tail');
  });

  it('sums usage with addUsage semantics', async () => {
    const { sink, rows } = recordingSink();
    const loop: AgentLoop = {
      run: async function* () {
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 2,
          estimatedCostUsd: 0.1,
        } satisfies AgentEvent;
        yield {
          type: 'usage',
          inputTokens: 3,
          outputTokens: 4,
          estimatedCostUsd: 0.2,
        } satisfies AgentEvent;
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {},
      }),
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker: async () => ({
        pass: true,
        score: 1,
        detail: 'ok',
        graderCostUsd: 0,
        infra: false,
      }),
    });

    const spec = baseSpec([
      { attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 },
    ]);
    await runner.run(spec);
    expect(rows[0]?.costUsd).toBeCloseTo(0.3);
    expect(rows[0]?.inputTokens).toBe(4);
    expect(rows[0]?.outputTokens).toBe(6);
  });

  it('forwards roomAudience private with marker-bearing run site', async () => {
    const { sink, rows } = recordingSink();
    let opts: Record<string, unknown> | undefined;
    const loop: AgentLoop = {
      run: async function* (_p, runOpts) {
        opts = runOpts as Record<string, unknown>;
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {},
      }),
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker: async () => ({
        pass: true,
        score: 1,
        detail: 'ok',
        graderCostUsd: 0,
        infra: false,
      }),
    });

    await runner.run(
      baseSpec([{ attemptId: 'att-9', task: loadedTask(), suiteId: 'engineer', attempt: 1 }]),
    );
    expect(opts?.roomAudience).toBe('private');
    expect(opts?.sessionKey).toBe('eval:att-9');
    expect(rows[0]?.seed).toBe(attemptSeedUint32('seed-a', 'engineer/bugfix/t1', 1));
  });
});
