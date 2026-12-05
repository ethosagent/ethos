import { runPool } from '@ethosagent/batch-runner';
import type { AgentEvent, AgentLoop, RunOptions } from '@ethosagent/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EvalResultSink, SuiteRunner } from '../suite-runner';
import { baseSpec, loadedTask, recordingSink } from './suite-runner-fixtures';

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
