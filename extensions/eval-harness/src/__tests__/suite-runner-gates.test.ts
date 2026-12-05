import { createHash } from 'node:crypto';
import { runPool } from '@ethosagent/batch-runner';
import type { AgentEvent, AgentLoop, RunOptions } from '@ethosagent/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AttemptRow,
  attemptSeedUint32,
  type EvalResultSink,
  SuiteRunner,
} from '../suite-runner';
import { baseSpec, loadedTask, manifest, recordingSink } from './suite-runner-fixtures';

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
