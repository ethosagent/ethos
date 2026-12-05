import { createHash } from 'node:crypto';
import { runPool } from '@ethosagent/batch-runner';
import type { AgentEvent, AgentLoop, RunOptions } from '@ethosagent/core';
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
import { StubStorage } from './stub-storage';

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
      run: async function* (_prompt: string, opts?: RunOptions) {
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
    const { sink, rows } = recordingSink();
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
      run: async function* (_prompt: string, opts?: RunOptions) {
        const signal = opts?.abortSignal;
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
      run: async function* (_p: string, runOpts?: RunOptions) {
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

describe('SuiteRunner lifecycle order', () => {
  it('records the attempt before disposeHome', async () => {
    const timeline: string[] = [];
    const loop: AgentLoop = {
      run: async function* () {
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const rows: AttemptRow[] = [];
    const sink: EvalResultSink = {
      startRun: () => {},
      recordAttempt: () => {
        timeline.push('record');
      },
      finishRun: () => {},
    };

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {
          timeline.push('dispose');
        },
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
      baseSpec([{ attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 }]),
    );
    expect(timeline).toEqual(['record', 'dispose']);
    expect(rows).toHaveLength(0);
  });
});

describe('SuiteRunner run budget gate', () => {
  it('aborts the pool so no further attempt starts after projection trips', async () => {
    const started: string[] = [];
    const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

    const loop: AgentLoop = {
      run: async function* () {
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.25,
        } satisfies AgentEvent;
        await delay(50);
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const { sink, rows } = recordingSink();

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => Date.now(),
      prepareHome: async (attemptId) => {
        started.push(attemptId);
        return {
          root: '/h',
          workspace: '/h/ws',
          personalityHash: 'h1',
          dispose: async () => {},
        };
      },
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker: async () => ({
        pass: true,
        score: 1,
        detail: 'ok',
        graderCostUsd: 0,
        infra: false,
      }),
    });

    const attempts = ['a0', 'a1', 'a2', 'a3', 'a4'].map((attemptId, i) => ({
      attemptId,
      task: loadedTask({ id: `engineer/bugfix/g${i}` }),
      suiteId: 'engineer',
      attempt: 1,
    }));

    const spec = baseSpec(attempts, {
      concurrency: 2,
      budgetUsd: 0.55,
      p90CostPerTask: 0.25,
      plannedAttempts: 5,
    });
    const summary = await runner.run(spec);
    expect(summary.stopReason).toBe('budget_stopped');
    expect(summary.completedAttempts).toBeLessThan(5);
    expect(rows.length).toBeLessThan(5);
    expect(started.length).toBe(rows.length);
    expect(started.length).toBeLessThan(5);
  });
});

describe('SuiteRunner timeout turns', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not start a scripted follow-up turn after env.timeoutSec', async () => {
    const { sink, rows } = recordingSink();
    const prompts: string[] = [];
    const loop: AgentLoop = {
      run: async function* (prompt: string, opts?: RunOptions) {
        prompts.push(prompt);
        const signal = opts?.abortSignal;
        if (prompt !== 'fix it') {
          throw new Error('follow-up should not run');
        }
        await new Promise<void>((_resolve, reject) => {
          const onAbort = (): void => {
            signal?.removeEventListener('abort', onAbort);
            reject(new DOMException('Aborted', 'AbortError'));
          };
          signal?.addEventListener('abort', onAbort);
        });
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
      {
        attemptId: 'a1',
        task: loadedTask({
          input: { prompt: 'fix it', turns: ['follow up'] },
          env: { ...manifest().env, timeoutSec: 1 },
        }),
        suiteId: 'engineer',
        attempt: 1,
      },
    ]);
    const runP = runner.run(spec);
    await vi.advanceTimersByTimeAsync(1001);
    await runP;
    expect(prompts).toEqual(['fix it']);
    expect(rows[0]?.outcome).toBe('timeout');
  });

  it('keeps budget_exceeded when the timeout timer fires after overspend', async () => {
    const { sink, rows } = recordingSink();
    const loop: AgentLoop = {
      run: async function* () {
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 5,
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
      {
        attemptId: 'a1',
        task: loadedTask({
          budget: { maxCostUsd: 1, maxToolCalls: 10 },
          env: { ...manifest().env, timeoutSec: 2 },
        }),
        suiteId: 'engineer',
        attempt: 1,
      },
    ]);
    const runP = runner.run(spec);
    await vi.advanceTimersByTimeAsync(2500);
    await runP;
    expect(rows[0]?.outcome).toBe('budget_exceeded');
  });
});

describe('SuiteRunner infra spend projection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('charges one agent turn when only the checker hits infra (checker-only retries, I1)', async () => {
    const { sink, rows, getFinish } = recordingSink();
    let checkerCalls = 0;
    const loop: AgentLoop = {
      run: async function* () {
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.4,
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
    const summary = await runP;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('pass');
    expect(rows[0]?.infraRetries).toBe(2);
    expect(summary.spentUsd).toBeCloseTo(0.4);
    expect(getFinish()?.spentUsd).toBeCloseTo(0.4);
  });
});

describe('SuiteRunner worker signal', () => {
  it('records an attempt when home.dispose fails under pool signal', async () => {
    const { sink, rows } = recordingSink();
    const errors: unknown[] = [];
    const loop: AgentLoop = {
      run: async function* () {
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      onError: (e) => {
        errors.push(e);
      },
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {
          throw new Error('dispose failed');
        },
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
    const summary = await runner.run(spec);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('pass');
    expect(errors.length).toBeGreaterThan(0);
    expect(summary.completedAttempts).toBe(1);
  });

  it('records agent_error when copyTree fails and still finishes the run', async () => {
    const { sink, rows, getFinish } = recordingSink();
    const loop: AgentLoop = {
      run: async function* () {
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const throwingStorage = {
      ...baseSpec([]).storage,
      async listEntries() {
        throw new Error('copyTree exploded');
      },
      async exists() {
        return true;
      },
      async mkdir() {},
    };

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

    const spec = baseSpec(
      [
        {
          attemptId: 'a1',
          task: { ...loadedTask(), dir: '/suite/tasks/t1' },
          suiteId: 'engineer',
          attempt: 1,
        },
      ],
      { storage: throwingStorage },
    );
    const summary = await runner.run(spec);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('agent_error');
    expect(getFinish()).not.toBeNull();
    expect(summary.completedAttempts).toBe(1);
  });
});

describe('SuiteRunner fix round 2', () => {
  it('does not abort an in-flight attempt when run budget projection trips', async () => {
    const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    const budgetTripped: string[] = [];
    let abortWhileInLoop = false;

    const slowLoop: AgentLoop = {
      run: async function* (_prompt: string, opts?: RunOptions) {
        const sig = opts?.abortSignal;
        await delay(40);
        if (sig?.aborted) abortWhileInLoop = true;
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.2,
        } satisfies AgentEvent;
        yield { type: 'done', text: 'slow-ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const fastLoop: AgentLoop = {
      run: async function* () {
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.2,
        } satisfies AgentEvent;
        yield { type: 'done', text: 'fast', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const { sink, rows } = recordingSink();
    type HomeKind = { __kind?: 'slow' | 'fast' };
    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => Date.now(),
      prepareHome: async (attemptId) => {
        if (attemptId === 'a0') budgetTripped.push(attemptId);
        const kind = attemptId === 'a0' ? 'slow' : 'fast';
        return {
          root: '/h',
          workspace: '/h/ws',
          personalityHash: 'h1',
          dispose: async () => {},
          __kind: kind,
        };
      },
      createLoop: async (home) => {
        const kind = (home as HomeKind).__kind ?? 'fast';
        return {
          loop: kind === 'slow' ? slowLoop : fastLoop,
          dispose: async () => {},
        };
      },
      checker: async () => ({
        pass: true,
        score: 1,
        detail: 'ok',
        graderCostUsd: 0,
        infra: false,
      }),
    });

    const attempts = ['a0', 'a1', 'a2'].map((attemptId, i) => ({
      attemptId,
      task: loadedTask({ id: `engineer/bugfix/g${i}` }),
      suiteId: 'engineer',
      attempt: 1,
    }));

    const summary = await runner.run(
      baseSpec(attempts, {
        concurrency: 2,
        budgetUsd: 0.45,
        p90CostPerTask: 0.2,
        plannedAttempts: 3,
        attemptOrder: 'listed',
      }),
    );
    const slowRow = rows.find((r) => r.attemptId === 'a0');
    expect(slowRow?.outcome).toBe('pass');
    expect(slowRow?.finalText).toContain('slow-ok');
    expect(abortWhileInLoop).toBe(false);
    expect(summary.stopReason).toBe('budget_stopped');
    expect(rows.length).toBeLessThan(3);
    expect(summary.completedAttempts).toBeGreaterThanOrEqual(1);
  });

  it('reports caller abort without budget_stopped or invalid coverage', async () => {
    const caller = new AbortController();
    const { sink, rows, getFinish } = recordingSink();
    const gate = new Promise<void>((resolve) => {
      setTimeout(resolve, 200);
    });

    const loop: AgentLoop = {
      run: async function* () {
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => Date.now(),
      prepareHome: async () => {
        await gate;
        return {
          root: '/h',
          workspace: '/h/ws',
          personalityHash: 'h1',
          dispose: async () => {},
        };
      },
      createLoop: async () => ({ loop, dispose: async () => {} }),
      checker: async () => ({
        pass: true,
        score: 1,
        detail: 'ok',
        graderCostUsd: 0,
        infra: false,
      }),
    });

    const attempts = Array.from({ length: 10 }, (_, i) => ({
      attemptId: `a${i}`,
      task: loadedTask({ id: `engineer/bugfix/c${i}` }),
      suiteId: 'engineer',
      attempt: 1,
    }));

    const runP = runner.run(
      baseSpec(attempts, { budgetUsd: 100, concurrency: 1, plannedAttempts: 10 }),
      caller.signal,
    );
    setTimeout(() => caller.abort(), 20);
    const summary = await runP;
    expect(summary.stopReason).toBeUndefined();
    expect(summary.status).not.toBe('budget_stopped');
    expect(summary.status).not.toBe('invalid');
    expect(rows.length).toBeLessThan(10);
    expect(getFinish()?.status).not.toBe('invalid');
  });

  it('records infra_error when caller aborts during infra backoff', async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const { sink, rows } = recordingSink();
    const loop: AgentLoop = {
      run: async function* () {
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.3,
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
        pass: false,
        score: 0,
        detail: 'daemon',
        graderCostUsd: 0,
        infra: true,
      }),
    });

    const spec = baseSpec([
      { attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 },
    ]);
    const runP = runner.run(spec, caller.signal);
    await vi.advanceTimersByTimeAsync(100);
    caller.abort();
    await vi.runAllTimersAsync();
    await runP;
    vi.useRealTimers();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('infra_error');
    expect(rows[0]?.infraRetries).toBe(1);
  });

  it('disposes home when recordAttempt throws', async () => {
    const timeline: string[] = [];
    const loop: AgentLoop = {
      run: async function* () {
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    let finishRunCalls = 0;
    const sink: EvalResultSink = {
      startRun: () => {},
      recordAttempt: () => {
        throw new Error('sink write failed');
      },
      finishRun: () => {
        finishRunCalls += 1;
      },
    };

    const errors: unknown[] = [];
    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      onError: (e) => {
        errors.push(e);
      },
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h1',
        dispose: async () => {
          timeline.push('dispose');
        },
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

    await expect(
      runner.run(
        baseSpec([{ attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 }]),
      ),
    ).rejects.toThrow('sink write failed');
    expect(timeline).toEqual(['dispose']);
    expect(finishRunCalls).toBe(1);
    expect(errors.some((e) => e instanceof Error && e.message === 'sink write failed')).toBe(true);
  });
});

describe('SuiteRunner fix round 3', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not dispose home twice when infra backoff aborts after pre-sleep dispose', async () => {
    const caller = new AbortController();
    const { sink, rows } = recordingSink();
    let disposeCount = 0;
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
        dispose: async () => {
          disposeCount += 1;
          if (disposeCount > 1) throw new Error('dispose called twice');
        },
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

    const spec = baseSpec([
      { attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 },
    ]);
    const runP = runner.run(spec, caller.signal);
    await vi.advanceTimersByTimeAsync(100);
    caller.abort();
    await vi.runAllTimersAsync();
    await runP;
    expect(disposeCount).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('infra_error');
  });

  it('records the attempt after sleep when abort races the timer winning', async () => {
    const caller = new AbortController();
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
        detail: 'daemon',
        graderCostUsd: 0,
        infra: true,
      }),
    });

    const spec = baseSpec([
      { attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 },
    ]);
    const runP = runner.run(spec, caller.signal);
    await vi.advanceTimersByTimeAsync(5000);
    caller.abort();
    await runP;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('infra_error');
  });
});

describe('SuiteRunner review fixes', () => {
  const okChecker = async (): Promise<CheckerResult> => ({
    pass: true,
    score: 1,
    detail: 'ok',
    graderCostUsd: 0,
    infra: false,
  });
  const home = async () => ({
    root: '/h',
    workspace: '/h/ws',
    personalityHash: 'h1',
    dispose: async () => {},
  });
  const one = (id = 'a1'): ResolvedRunSpec['attempts'][number] => ({
    attemptId: id,
    task: loadedTask(),
    suiteId: 'engineer',
    attempt: 1,
  });

  describe('provider error events', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    for (const code of ['llm_error', 'streaming_timeout', 'model_unresolved']) {
      it(`a ${code} error event is infra_error, skips the checker, and is retried`, async () => {
        const { sink, rows } = recordingSink();
        let runs = 0;
        const checker = vi.fn(okChecker);
        const loop: AgentLoop = {
          run: async function* () {
            runs += 1;
            yield { type: 'error', error: 'provider 503', code } satisfies AgentEvent;
            yield { type: 'done', text: '', turnCount: 0 } satisfies AgentEvent;
          },
        } as unknown as AgentLoop;
        const runner = new SuiteRunner({
          pool: runPool,
          sink,
          now: () => 0,
          prepareHome: home,
          createLoop: async () => ({ loop, dispose: async () => {} }),
          checker,
        });
        const runP = runner.run(baseSpec([one()]));
        await vi.runAllTimersAsync();
        await runP;
        expect(checker).not.toHaveBeenCalled();
        expect(runs).toBe(3);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.outcome).toBe('infra_error');
        expect(rows[0]?.infraRetries).toBe(2);
        expect(rows[0]?.checkerDetail).toContain('provider 503');
      });
    }

    it('a provider error then recovery on retry records the retried pass', async () => {
      const { sink, rows } = recordingSink();
      let runs = 0;
      const loop: AgentLoop = {
        run: async function* () {
          runs += 1;
          if (runs === 1) {
            yield { type: 'error', error: 'boom', code: 'llm_error' } satisfies AgentEvent;
          }
          yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      const runP = runner.run(baseSpec([one()]));
      await vi.runAllTimersAsync();
      await runP;
      expect(rows[0]?.outcome).toBe('pass');
      expect(rows[0]?.infraRetries).toBe(1);
    });
  });

  describe('setup failures', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('a prepareHome throw is infra_error (retried), not agent_error', async () => {
      const { sink, rows } = recordingSink();
      let calls = 0;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: async () => {
          calls += 1;
          throw new Error('Cannot connect to the Docker daemon');
        },
        createLoop: async () => {
          throw new Error('unreachable');
        },
        checker: okChecker,
      });
      const runP = runner.run(baseSpec([one()]));
      await vi.runAllTimersAsync();
      await runP;
      expect(calls).toBe(3);
      expect(rows[0]?.outcome).toBe('infra_error');
      expect(rows[0]?.checkerDetail).toContain('Docker daemon');
    });

    it('a createLoop throw is infra_error', async () => {
      const { sink, rows } = recordingSink();
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => {
          throw new Error('image pull failed');
        },
        checker: okChecker,
      });
      const runP = runner.run(baseSpec([one()]));
      await vi.runAllTimersAsync();
      await runP;
      expect(rows[0]?.outcome).toBe('infra_error');
    });

    it('a loop that throws during the run stays agent_error', async () => {
      const { sink, rows } = recordingSink();
      const loop: AgentLoop = {
        // biome-ignore lint/correctness/useYield: throws before yielding on purpose
        run: async function* () {
          throw new Error('loop exploded');
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      const runP = runner.run(baseSpec([one()]));
      await vi.runAllTimersAsync();
      await runP;
      expect(rows[0]?.outcome).toBe('agent_error');
      expect(rows[0]?.infraRetries).toBe(0);
    });
  });

  describe('drainTurn keeps an earlier outcome', () => {
    it('a throw after budget_exceeded stays budget_exceeded', async () => {
      const { sink, rows } = recordingSink();
      const loop: AgentLoop = {
        run: async function* () {
          yield {
            type: 'usage',
            inputTokens: 1,
            outputTokens: 1,
            estimatedCostUsd: 5,
          } satisfies AgentEvent;
          throw new Error('provider closed the stream');
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      await runner.run(baseSpec([one()]));
      expect(rows[0]?.outcome).toBe('budget_exceeded');
    });

    it('a caller cancel mid-run is not recorded as agent_error', async () => {
      const caller = new AbortController();
      const { sink, rows } = recordingSink();
      const loop: AgentLoop = {
        // biome-ignore lint/correctness/useYield: throws before yielding on purpose
        run: async function* () {
          caller.abort();
          throw new Error('socket hang up');
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      const summary = await runner.run(baseSpec([one()]), caller.signal);
      expect(rows.filter((r) => r.outcome === 'agent_error')).toHaveLength(0);
      expect(rows.filter((r) => r.outcome === 'timeout')).toHaveLength(0);
      expect(summary.status).toBe('failed');
    });
  });

  describe('rubric judge', () => {
    it('passes spec.judge and the task resources into the checker context', async () => {
      const { sink } = recordingSink();
      const judge = {
        name: 'j',
        model: 'judge-model',
        maxContextTokens: 1,
        supportsCaching: false,
        supportsThinking: false,
        complete: async function* () {},
        countTokens: async () => 0,
      };
      const seen: Array<Record<string, unknown>> = [];
      const loop: AgentLoop = {
        run: async function* () {
          yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: async (_spec, ctx) => {
          seen.push({ judge: ctx.judge, memoryMb: ctx.memoryMb, cpu: ctx.cpu });
          return okChecker();
        },
      });
      await runner.run(baseSpec([one()], { judge }));
      expect(seen[0]?.judge).toBe(judge);
      expect(seen[0]?.memoryMb).toBe(512);
      expect(seen[0]?.cpu).toBe(1);
    });
  });

  describe('dead store', () => {
    it('stops starting new attempts once recordAttempt fails, and still throws', async () => {
      let started = 0;
      const sink: EvalResultSink = {
        startRun: () => {},
        recordAttempt: () => {
          throw new Error('disk full');
        },
        finishRun: () => {},
      };
      const loop: AgentLoop = {
        run: async function* () {
          yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: async () => {
          started += 1;
          return home();
        },
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      const attempts = Array.from({ length: 6 }, (_, i) => ({
        attemptId: `a${i}`,
        task: loadedTask({ id: `engineer/bugfix/d${i}` }),
        suiteId: 'engineer',
        attempt: 1,
      }));
      await expect(
        runner.run(baseSpec(attempts, { concurrency: 1, attemptOrder: 'listed' })),
      ).rejects.toThrow('disk full');
      expect(started).toBe(1);
    });
  });

  describe('resume', () => {
    it('skips (taskId, attempt) pairs the sink already holds for this runId', async () => {
      const { sink, rows, getFinish } = recordingSink();
      const asked: string[] = [];
      sink.existingAttempts = (runId) => {
        asked.push(runId);
        return [{ taskId: 'engineer/bugfix/r0', attempt: 1 }];
      };
      const prepared: string[] = [];
      const loop: AgentLoop = {
        run: async function* () {
          yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: async (attemptId) => {
          prepared.push(attemptId);
          return home();
        },
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      const attempts = [
        {
          attemptId: 'r0-1',
          task: loadedTask({ id: 'engineer/bugfix/r0' }),
          suiteId: 'engineer',
          attempt: 1,
        },
        {
          attemptId: 'r0-2',
          task: loadedTask({ id: 'engineer/bugfix/r0' }),
          suiteId: 'engineer',
          attempt: 2,
        },
        {
          attemptId: 'r1-1',
          task: loadedTask({ id: 'engineer/bugfix/r1' }),
          suiteId: 'engineer',
          attempt: 1,
        },
      ];
      const summary = await runner.run(baseSpec(attempts, { attemptOrder: 'listed' }));
      expect(asked).toEqual(['run-1']);
      expect(prepared.sort()).toEqual(['r0-2', 'r1-1']);
      expect(rows.map((r) => r.attemptId).sort()).toEqual(['r0-2', 'r1-1']);
      expect(summary.completedAttempts).toBe(3);
      expect(summary.status).toBe('completed');
      expect(getFinish()?.completedAttempts).toBe(3);
    });

    it('records the task source kind on every attempt row', async () => {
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
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      await runner.run(baseSpec([{ ...one(), task: loadedTask({ source: { kind: 'mined' } }) }]));
      expect(rows[0]?.source).toBe('mined');
    });

    it('runs everything when the sink has no existingAttempts', async () => {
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
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      await runner.run(baseSpec([one('x1'), { ...one('x2'), attempt: 2 }]));
      expect(rows).toHaveLength(2);
    });
  });
});

describe('SuiteRunner infra retries never re-run a paid turn unchecked (final review I1)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a checker that returns infra twice then pass reruns only the checker, on the same home', async () => {
    const { sink, rows, getFinish } = recordingSink();
    let loopsCreated = 0;
    let homesPrepared = 0;
    let homesDisposed = 0;
    const workspaces: string[] = [];
    let checkerCalls = 0;
    const loop: AgentLoop = {
      run: async function* () {
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.4,
        } satisfies AgentEvent;
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;
    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      now: () => 0,
      prepareHome: async () => {
        homesPrepared += 1;
        return {
          root: '/h',
          workspace: '/h/ws',
          personalityHash: 'h1',
          dispose: async () => {
            homesDisposed += 1;
          },
        };
      },
      createLoop: async () => {
        loopsCreated += 1;
        return { loop, dispose: async () => {} };
      },
      checker: async (_spec, ctx) => {
        checkerCalls += 1;
        workspaces.push(ctx.workspaceDir);
        if (checkerCalls < 3) {
          return { pass: false, score: 0, detail: 'daemon', graderCostUsd: 0.01, infra: true };
        }
        return { pass: true, score: 1, detail: 'ok', graderCostUsd: 0.01, infra: false };
      },
    });
    const runP = runner.run(
      baseSpec([{ attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 }]),
    );
    await vi.runAllTimersAsync();
    const summary = await runP;
    expect(loopsCreated).toBe(1);
    expect(homesPrepared).toBe(1);
    expect(checkerCalls).toBe(3);
    expect(workspaces).toEqual(['/h/ws', '/h/ws', '/h/ws']);
    expect(homesDisposed).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('pass');
    expect(rows[0]?.infraRetries).toBe(2);
    // One agent turn plus three grader calls, and the row stores what was charged (M2).
    expect(summary.spentUsd).toBeCloseTo(0.43, 12);
    expect(getFinish()?.spentUsd).toBeCloseTo(0.43, 12);
    expect((rows[0]?.costUsd ?? 0) + (rows[0]?.graderCostUsd ?? 0)).toBeCloseTo(0.43, 12);
  });

  it('an agent-phase infra retry is refused by the budget gate: no re-run, budget_stopped', async () => {
    const { sink, rows } = recordingSink();
    let runs = 0;
    const checker = vi.fn(
      async (): Promise<CheckerResult> => ({
        pass: true,
        score: 1,
        detail: 'ok',
        graderCostUsd: 0,
        infra: false,
      }),
    );
    const loop: AgentLoop = {
      run: async function* () {
        runs += 1;
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.5,
        } satisfies AgentEvent;
        yield { type: 'error', error: 'provider 503', code: 'llm_error' } satisfies AgentEvent;
        yield { type: 'done', text: '', turnCount: 0 } satisfies AgentEvent;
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
      checker,
    });
    // Gate 1: 0 + 1 × 0.6 ≤ 1 admits. Retry: 0.5 spent + 1 × 0.6 = 1.1 > 1 refuses.
    const runP = runner.run(
      baseSpec([{ attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 }], {
        budgetUsd: 1,
        p90CostPerTask: 0.6,
      }),
    );
    await vi.runAllTimersAsync();
    const summary = await runP;
    expect(runs).toBe(1);
    expect(checker).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('infra_error');
    expect(rows[0]?.infraRetries).toBe(0);
    expect(summary.stopReason).toBe('budget_stopped');
    expect(summary.spentUsd).toBeCloseTo(0.5, 12);
  });

  it('an agent-phase infra retry the budget admits re-runs the turn and charges both', async () => {
    const { sink, rows } = recordingSink();
    let runs = 0;
    const loop: AgentLoop = {
      run: async function* () {
        runs += 1;
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.5,
        } satisfies AgentEvent;
        if (runs === 1) {
          yield { type: 'error', error: 'boom', code: 'llm_error' } satisfies AgentEvent;
        }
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
    const runP = runner.run(
      baseSpec([{ attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 }], {
        budgetUsd: 10,
        p90CostPerTask: 0.6,
      }),
    );
    await vi.runAllTimersAsync();
    const summary = await runP;
    expect(runs).toBe(2);
    expect(rows[0]?.outcome).toBe('pass');
    expect(rows[0]?.infraRetries).toBe(1);
    expect(summary.stopReason).toBeUndefined();
    expect(summary.spentUsd).toBeCloseTo(1, 12);
    expect(rows[0]?.costUsd).toBeCloseTo(1, 12);
  });
});

describe('SuiteRunner checker mount (final review M5)', () => {
  it('clears stale files from home/checker before copying the task checker', async () => {
    const { InMemoryStorage } = await import('@ethosagent/storage-fs');
    const storage = new InMemoryStorage();
    await storage.mkdir('/suite/tasks/t1/checker');
    await storage.mkdir('/h/checker');
    await storage.write('/suite/tasks/t1/checker/check.sh', 'exit 0\n');
    await storage.write('/h/checker/stale.sh', 'exit 0\n');
    let mounted: string[] = [];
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
      checker: async (_spec, ctx) => {
        mounted = (await storage.list(ctx.checkerDir)).sort();
        return { pass: true, score: 1, detail: 'ok', graderCostUsd: 0, infra: false };
      },
    });
    await runner.run(
      baseSpec([{ attemptId: 'a1', task: loadedTask(), suiteId: 'engineer', attempt: 1 }], {
        storage,
      }),
    );
    expect(rows[0]?.outcome).toBe('pass');
    expect(mounted).toEqual(['check.sh']);
  });
});

describe('SuiteRunner judge retries go through the budget gate (final review round 2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function judgeRun(budgetUsd: number) {
    const { sink, rows } = recordingSink();
    let checkerCalls = 0;
    const loop: AgentLoop = {
      run: async function* () {
        yield {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.5,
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
      checker: async () => {
        checkerCalls += 1;
        return { pass: false, score: 0, detail: 'judge 503', graderCostUsd: 0.01, infra: true };
      },
    });
    const task = loadedTask({
      checker: {
        all: [
          { kind: 'answer', run: '{"match":"contains","expected":"ok"}' },
          { kind: 'rubric', run: 'Is it ok?' },
        ],
      },
    });
    const runP = runner.run(
      baseSpec([{ attemptId: 'a1', task, suiteId: 'engineer', attempt: 1 }], {
        budgetUsd,
        p90CostPerTask: 0.6,
      }),
    );
    return { runP, rows, calls: () => checkerCalls };
  }

  it('a rubric checker infra retry the budget refuses is not re-run', async () => {
    // Retry projection: 0.51 spent + 1 × 0.6 > 1.
    const { runP, rows, calls } = judgeRun(1);
    await vi.runAllTimersAsync();
    const summary = await runP;
    expect(calls()).toBe(1);
    expect(rows[0]?.outcome).toBe('infra_error');
    expect(rows[0]?.infraRetries).toBe(0);
    expect(summary.stopReason).toBe('budget_stopped');
  });

  it('a rubric checker infra retry the budget admits is re-run', async () => {
    const { runP, rows, calls } = judgeRun(10);
    await vi.runAllTimersAsync();
    const summary = await runP;
    expect(calls()).toBe(3);
    expect(rows[0]?.infraRetries).toBe(2);
    expect(summary.stopReason).toBeUndefined();
  });
});
