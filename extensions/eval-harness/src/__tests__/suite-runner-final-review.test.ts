import { runPool } from '@ethosagent/batch-runner';
import type { AgentEvent, AgentLoop } from '@ethosagent/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckerResult } from '../checkers';
import { SuiteRunner } from '../suite-runner';
import { baseSpec, loadedTask, recordingSink } from './suite-runner-fixtures';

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
