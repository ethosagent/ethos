// The stored `goal.costUsd` is what a mission's budget hold settles at (`createOnGoalEnded`:
// `goal.costUsd ?? hold.reservedUsd`), so it must be the goal's WHOLE spend on every ending path:
// the plan turn, every attempt, the judge, and the workspace's compute. A path that cannot know its
// spend writes null, which settles the whole hold: an over-count, never an under-count.
// Enforcer: `stampSpend` (src/goal-cost.ts), called by GoalRunner.setStatus.

import { activeUsageScope } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AcceptanceSpec, AgentEvent, GoalStatus } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GoalRunner, type GoalWorkspacePort } from '../index';
import { failJudge, passJudge } from './helpers/judges';

const usage = (usd: number): AgentEvent => ({
  type: 'usage',
  inputTokens: 1,
  outputTokens: 1,
  estimatedCostUsd: usd,
});
const done: AgentEvent = { type: 'done', text: 'out', turnCount: 1 };
const boom: AgentEvent = { type: 'error', error: 'boom', code: 'execution_failed' };
const gen = (events: AgentEvent[]) =>
  async function* (): AsyncGenerator<AgentEvent> {
    for (const e of events) yield e;
  };
const CRITERIA: AcceptanceSpec = {
  checks: [{ id: 'c', description: 'the output names a unicorn' }],
  rubric: [],
  threshold: 1,
};

async function until(check: () => boolean): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('timed out');
}

describe('goal.costUsd is the goal whole spend on every ending path', () => {
  let store: SQLiteGoalStore;
  const runners: GoalRunner[] = [];
  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });
  afterEach(async () => {
    for (const r of runners.splice(0)) await r.shutdown();
    store.close();
  });
  const make = (cfg: ConstructorParameters<typeof GoalRunner>[0]) => {
    const r = new GoalRunner(cfg);
    runners.push(r);
    return r;
  };
  const goalOf = (extra = {}) =>
    store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
      ...extra,
    });
  const reach = (id: string, s: GoalStatus) => until(() => store.get(id)?.status === s);

  it('two attempts then a failure: plan + attempt 1 + attempt 2', async () => {
    const goal = goalOf({ maxAttempts: 3, acceptanceCriteria: CRITERIA });
    const r = make({
      store,
      judgeCheck: failJudge(),
      runPlan: gen([usage(0.01), { type: 'done', text: 'a plan', turnCount: 1 }]),
      runAttempt: (sk: string) =>
        gen(sk.endsWith('attempt-1') ? [usage(0.03), done] : [usage(0.04), boom])(),
    });
    await r.startGoal(goal.id);
    await reach(goal.id, 'failed');
    expect(store.get(goal.id)?.costUsd).toBeCloseTo(0.08, 6);
  });

  it('a stream that errors before any usage event settles the whole hold (null), even after a spending plan', async () => {
    const goal = goalOf();
    const r = make({
      store,
      runPlan: gen([usage(0.01), { type: 'done', text: 'a plan', turnCount: 1 }]),
      runAttempt: gen([boom]),
    });
    await r.startGoal(goal.id);
    await reach(goal.id, 'failed');
    expect(store.get(goal.id)?.costUsd).toBeNull();
  });

  it('a judge call spend is counted', async () => {
    const goal = goalOf({ acceptanceCriteria: CRITERIA });
    const r = make({
      store,
      judgeCheck: async () => {
        activeUsageScope()?.onSpend?.(0.005);
        return { pass: true, evidence: 'ok' };
      },
      runAttempt: gen([usage(0.02), done]),
    });
    await r.startGoal(goal.id);
    await reach(goal.id, 'completed');
    expect(store.get(goal.id)?.costUsd).toBeCloseTo(0.025, 6);
  });

  it('workspace compute is counted on a completed and on a failed goal', async () => {
    const workspace: GoalWorkspacePort = {
      prefetch: () => {},
      parked: () => {},
      ended: () => {},
      interrupted: () => {},
      computeCostUsd: () => 0.15,
    };
    const ok = goalOf();
    const bad = goalOf();
    const r = make({
      store,
      judgeCheck: passJudge,
      workspace,
      runAttempt: (sk: string) =>
        gen(sk.includes(ok.id) ? [usage(0.4), done] : [usage(0.1), boom])(),
    });
    await r.startGoal(ok.id);
    await reach(ok.id, 'completed');
    await r.startGoal(bad.id);
    await reach(bad.id, 'failed');
    expect(store.get(ok.id)?.costUsd).toBeCloseTo(0.55, 6);
    expect(store.get(bad.id)?.costUsd).toBeCloseTo(0.25, 6);
  });
});
