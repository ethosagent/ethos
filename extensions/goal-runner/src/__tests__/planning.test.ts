import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, GoalStore } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { GoalRunner } from '../index';
import { failJudge, passJudge } from './helpers/judges';

/** Judges every goal met: these tests exercise run mechanics, not the judge. */

/** Async generator yielding the given events in order. */
function fakeGen(events: AgentEvent[]) {
  return async function* (): AsyncGenerator<AgentEvent> {
    for (const event of events) yield event;
  };
}

async function waitForStatus(
  store: GoalStore,
  id: string,
  status: string,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (store.get(id)?.status === status) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`Timed out waiting for goal ${id} to reach status "${status}"`);
}

function makeGoal(store: GoalStore) {
  return store.create({
    userId: 'user-1',
    personalityId: 'tester',
    origin: 'cli',
    title: 'Test goal',
    goalText: 'Do the thing',
  });
}

describe('GoalRunner planning phase', () => {
  let store: SQLiteGoalStore;

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });

  it('(a) plans first: run_start → plan_start → plan_ready, then runs attempt 1 with the plan', async () => {
    const goal = makeGoal(store);
    let attemptFirstMessage: string | undefined;
    const runner = new GoalRunner({
      judgeCheck: passJudge,
      store,
      runPlan: fakeGen([
        { type: 'text_delta', text: 'STEP 1: investigate. STEP 2: act.' },
        { type: 'done', text: 'STEP 1: investigate. STEP 2: act.', turnCount: 1 },
      ]),
      runAttempt: async function* (_sk: string, firstMessage: string): AsyncGenerator<AgentEvent> {
        attemptFirstMessage = firstMessage;
        yield { type: 'done', text: 'final output', turnCount: 1 };
      },
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    // Plan persisted onto the goal.
    const final = store.get(goal.id);
    expect(final?.planMd).toBe('STEP 1: investigate. STEP 2: act.');

    // Event ordering: run_start → plan_start → plan_ready, all before execution.
    const types = store.getEvents(goal.id).map((e) => e.eventType);
    expect(types[0]).toBe('run_start');
    expect(types[1]).toBe('plan_start');
    expect(types[2]).toBe('plan_ready');
    expect(types.filter((t) => t === 'run_start')).toHaveLength(1);

    const events = store.getEvents(goal.id);
    const planStart = events.find((e) => e.eventType === 'plan_start');
    expect(planStart?.payload.sessionKey).toBe(`goal:${goal.id}:plan`);
    const planReady = events.find((e) => e.eventType === 'plan_ready');
    expect(planReady?.payload.summary).toContain('STEP 1');

    // The plan is injected into the attempt's first message.
    expect(attemptFirstMessage).toContain('## Plan');
    expect(attemptFirstMessage).toContain('STEP 1: investigate. STEP 2: act.');
  });

  // g_a2d7260303f34059: the plan said "parse the CSV, batch 10 symbols" and the
  // retry never read the CSV — the retry's first message carried the gaps but
  // not the plan. Every attempt's first message now carries it, and so does
  // the system-prompt injector (before_prompt_build).
  it('(a1) carries the plan into every attempt: retry first message + system prompt', async () => {
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Load the CSV',
      acceptanceCriteria: {
        checks: [{ id: 'c1', description: 'All CSV symbols loaded' }],
        rubric: [],
        threshold: 0.8,
      },
      maxAttempts: 2,
    });
    const plan = 'STEP 1: parse Nse_All_Stocks.csv. STEP 2: batch 10 symbols.';
    const firstMessages: string[] = [];
    const systemPrepends: string[] = [];
    const hooks = new DefaultHookRegistry();
    const runner = new GoalRunner({
      store,
      hooks,
      judgeCheck: failJudge('no symbol count shown'),
      runPlan: fakeGen([{ type: 'done', text: plan, turnCount: 1 }]),
      runAttempt: async function* (sk: string, firstMessage: string): AsyncGenerator<AgentEvent> {
        firstMessages.push(firstMessage);
        const built = await hooks.fireModifying('before_prompt_build', {
          sessionId: sk,
          personalityId: 'tester',
          platform: 'cli',
        } as never);
        systemPrepends.push(String((built as { prependSystem?: string }).prependSystem ?? ''));
        yield { type: 'done', text: 'started', turnCount: 1 };
      },
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'exhausted');

    expect(firstMessages).toHaveLength(2);
    for (const message of firstMessages) expect(message).toContain(plan);
    for (const prepend of systemPrepends) expect(prepend).toContain(plan);
    // The retry prompt carries the previous verdict's gaps beside the plan.
    expect(firstMessages[1]).toContain('## Gap Report');
    expect(firstMessages[1]).toContain('FAIL All CSV symbols loaded');
    expect(firstMessages[1]).toContain('## Plan');
  });

  // A `returnDirect` tool's answer reaches a turn only as `done.text`, after any
  // preamble the model streamed: the plan and the attempt output are the whole
  // reply (`answerSuffix`, @ethosagent/types).
  it('(a2) a returnDirect plan and output keep the streamed preamble', async () => {
    const goal = makeGoal(store);
    let attemptFirstMessage: string | undefined;
    const runner = new GoalRunner({
      judgeCheck: passJudge,
      store,
      runPlan: fakeGen([
        { type: 'text_delta', text: 'Let me think.' },
        { type: 'done', text: 'STEP 1: act.', turnCount: 1 },
      ]),
      runAttempt: async function* (_sk: string, firstMessage: string): AsyncGenerator<AgentEvent> {
        attemptFirstMessage = firstMessage;
        yield { type: 'text_delta', text: 'Let me look that up.' };
        yield { type: 'done', text: 'DIRECT ANSWER', turnCount: 1 };
      },
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    const final = store.get(goal.id);
    expect(final?.planMd).toBe('Let me think.\n\nSTEP 1: act.');
    expect(attemptFirstMessage).toContain('STEP 1: act.');
    expect(final?.outputMd).toBe('Let me look that up.\n\nDIRECT ANSWER');
  });

  it('(b) planning error → goal failed, attempt NEVER runs', async () => {
    const goal = makeGoal(store);
    let attemptCalled = false;
    const runner = new GoalRunner({
      store,
      runPlan: fakeGen([{ type: 'error', error: 'model exploded', code: 'execution_failed' }]),
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        attemptCalled = true;
        yield { type: 'done', text: 'should not run', turnCount: 1 };
      },
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'failed');

    const final = store.get(goal.id);
    expect(final?.status).toBe('failed');
    expect(final?.errorText).toMatch(/Planning failed: model exploded/);
    expect(final?.planMd).toBeNull();
    expect(attemptCalled).toBe(false);

    const types = store.getEvents(goal.id).map((e) => e.eventType);
    expect(types).not.toContain('plan_ready');
    expect(types).not.toContain('done');
  });

  it('(c) planning produces no plan → goal failed', async () => {
    const goal = makeGoal(store);
    let attemptCalled = false;
    const runner = new GoalRunner({
      store,
      runPlan: fakeGen([{ type: 'done', text: '   ', turnCount: 1 }]),
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        attemptCalled = true;
        yield { type: 'done', text: 'should not run', turnCount: 1 };
      },
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'failed');

    const final = store.get(goal.id);
    expect(final?.status).toBe('failed');
    expect(final?.errorText).toMatch(/Planning produced no plan/);
    expect(attemptCalled).toBe(false);
  });

  // A failed goal keeps what it spent: `onGoalEnded` settles a mission goal's budget hold with
  // `goal.costUsd`, and a null cost settles the WHOLE hold (mission-runner `createOnGoalEnded`).
  it('(c2) planning that spent money and produced no plan → goal failed with that cost', async () => {
    const goal = makeGoal(store);
    const runner = new GoalRunner({
      store,
      runPlan: fakeGen([
        { type: 'usage', inputTokens: 100, outputTokens: 10, estimatedCostUsd: 0.01 },
        { type: 'usage', inputTokens: 100, outputTokens: 10, estimatedCostUsd: 0.011 },
        { type: 'done', text: '', turnCount: 1 },
      ]),
      runAttempt: fakeGen([{ type: 'done', text: 'x', turnCount: 1 }]),
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'failed');
    expect(store.get(goal.id)?.costUsd).toBeCloseTo(0.021, 6);
  });

  it('(c3) a planning error after spend → goal failed with that cost', async () => {
    const goal = makeGoal(store);
    const runner = new GoalRunner({
      store,
      runPlan: fakeGen([
        { type: 'usage', inputTokens: 100, outputTokens: 10, estimatedCostUsd: 0.02 },
        { type: 'error', error: 'model exploded', code: 'execution_failed' },
      ]),
      runAttempt: fakeGen([{ type: 'done', text: 'x', turnCount: 1 }]),
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'failed');
    expect(store.get(goal.id)?.costUsd).toBeCloseTo(0.02, 6);
  });

  it('(c4) an attempt that spent money then failed → goal failed with that cost; no spend leaves it null', async () => {
    const spent = makeGoal(store);
    const idle = makeGoal(store);
    const runner = new GoalRunner({
      store,
      runAttempt: (sk: string) =>
        fakeGen(
          sk.includes(spent.id)
            ? [
                { type: 'usage', inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.05 },
                { type: 'error', error: 'boom', code: 'execution_failed' },
              ]
            : [{ type: 'error', error: 'boom', code: 'execution_failed' }],
        )(),
    });
    await runner.startGoal(spent.id);
    await waitForStatus(store, spent.id, 'failed');
    await runner.startGoal(idle.id);
    await waitForStatus(store, idle.id, 'failed');
    expect(store.get(spent.id)?.costUsd).toBeCloseTo(0.05, 6);
    expect(store.get(idle.id)?.costUsd).toBeNull();
  });

  // The settled cost of a mission goal is `goal.costUsd`: it must be the plan turn plus the attempt,
  // not the latest attempt alone, or the mission hold under-settles by the planning turn's cost.
  it('(c5) a completed goal stores the plan turn plus the attempt cost', async () => {
    const goal = makeGoal(store);
    const runner = new GoalRunner({
      judgeCheck: passJudge,
      store,
      runPlan: fakeGen([
        { type: 'usage', inputTokens: 100, outputTokens: 10, estimatedCostUsd: 0.01 },
        { type: 'done', text: 'a plan', turnCount: 1 },
      ]),
      runAttempt: fakeGen([
        { type: 'usage', inputTokens: 100, outputTokens: 10, estimatedCostUsd: 0.02 },
        { type: 'done', text: 'final output', turnCount: 1 },
      ]),
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');
    expect(store.get(goal.id)?.costUsd).toBeCloseTo(0.03, 6);
  });

  it('(c6) an attempt that fails after a spending plan keeps the plan cost too', async () => {
    const goal = makeGoal(store);
    const runner = new GoalRunner({
      store,
      runPlan: fakeGen([
        { type: 'usage', inputTokens: 100, outputTokens: 10, estimatedCostUsd: 0.01 },
        { type: 'done', text: 'a plan', turnCount: 1 },
      ]),
      runAttempt: fakeGen([
        { type: 'usage', inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.05 },
        { type: 'error', error: 'boom', code: 'execution_failed' },
      ]),
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'failed');
    expect(store.get(goal.id)?.costUsd).toBeCloseTo(0.06, 6);
  });

  it('(d) without runPlan: no planning, run_start once, attempt runs (behavior preserved)', async () => {
    const goal = makeGoal(store);
    const runner = new GoalRunner({
      judgeCheck: passJudge,
      store,
      runAttempt: fakeGen([{ type: 'done', text: 'final output', turnCount: 1 }]),
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    const types = store.getEvents(goal.id).map((e) => e.eventType);
    expect(types[0]).toBe('run_start');
    expect(types.filter((t) => t === 'run_start')).toHaveLength(1);
    expect(types).not.toContain('plan_start');
    expect(types).not.toContain('plan_ready');
    expect(store.get(goal.id)?.status).toBe('completed');
    expect(store.get(goal.id)?.planMd).toBeNull();
  });

  it('(e) resume of an already-ran goal does not re-plan', async () => {
    const goal = makeGoal(store);
    // Seed a prior attempt so resume re-enters the loop directly (already ran).
    store.saveAttempt({
      goalId: goal.id,
      n: 1,
      sessionKey: `goal:${goal.id}:attempt-1`,
      outputMd: 'prior partial',
      artifacts: null,
      verdict: null,
      strategyUsed: 'first',
      costUsd: null,
      traceId: null,
      startedAt: Date.now(),
      completedAt: null,
    });
    store.updateStatus(goal.id, 'interrupted');

    let planCalled = false;
    const runner = new GoalRunner({
      judgeCheck: passJudge,
      store,
      hooks: new DefaultHookRegistry(),
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        planCalled = true;
        yield { type: 'done', text: 'plan', turnCount: 1 };
      },
      runAttempt: fakeGen([{ type: 'done', text: 'resumed output', turnCount: 1 }]),
    });

    await runner.resume(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    expect(planCalled).toBe(false);
    const types = store.getEvents(goal.id).map((e) => e.eventType);
    expect(types).not.toContain('plan_start');
    expect(types).not.toContain('plan_ready');
  });
});
