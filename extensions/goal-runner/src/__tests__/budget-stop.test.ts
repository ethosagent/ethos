import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, GoalStore } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { COST_CAP_PREFIX } from '../budget-stop';
import { GoalRunner } from '../index';
import { failJudge, passJudge } from './helpers/judges';

// A goal stopped by its `maxCostUsd` ends `failed` with the cap text and the `budget_exceeded` code,
// never the bare "Aborted" the real AgentLoop surfaces for the abort. Enforcer: `budget-stop.ts`
// (`stopForBudget`, `budgetStopEvent`), used by `GoalRunner` and `drainPlanStream`.

async function waitForStatus(store: GoalStore, id: string, status: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (store.get(id)?.status === status) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(
    `Timed out waiting for goal ${id} to reach "${status}", got ${store.get(id)?.status}`,
  );
}

const usage = (usd: number): AgentEvent => ({
  type: 'usage',
  inputTokens: 1,
  outputTokens: 1,
  estimatedCostUsd: usd,
});

/** Spends past the cap, then ends the way AgentLoop does on an abort: an `aborted` error event. */
function overspend(usd: number) {
  return async function* (_sk: string, _m: string, opts: { abortSignal: AbortSignal }) {
    yield usage(usd);
    if (!opts.abortSignal.aborted) await new Promise((r) => setTimeout(r, 50));
    yield { type: 'error', error: 'Aborted', code: 'aborted' } as AgentEvent;
  };
}

describe('a budget stop says so', () => {
  let store: SQLiteGoalStore;
  const make = (maxCostUsd: number) =>
    store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'T',
      goalText: 'do',
      maxCostUsd,
    });

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });

  it('attempt: failed with the cap text and budget_exceeded, not Aborted', async () => {
    const goal = make(1);
    const runner = new GoalRunner({ store, judgeCheck: passJudge, runAttempt: overspend(1.32) });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'failed');
    const final = store.get(goal.id);
    expect(final?.errorText).toBe("Stopped at the goal's cost cap: spent $1.32 of $1.00.");
    expect(final?.errorText?.startsWith(COST_CAP_PREFIX)).toBe(true);
    expect(final?.errorText).not.toMatch(/Aborted/);
    const errors = store.getEvents(goal.id).filter((e) => e.eventType === 'error');
    expect(errors.map((e) => e.payload.code)).toContain('budget_exceeded');
    expect(errors.map((e) => e.payload.code)).not.toContain('aborted');
  });

  it('planning: failed with the cap text and budget_exceeded, not Aborted', async () => {
    const goal = make(1);
    const runner = new GoalRunner({
      store,
      judgeCheck: passJudge,
      runPlan: overspend(1.32),
      runAttempt: async function* () {
        yield { type: 'done', text: 'never', turnCount: 1 } as AgentEvent;
      },
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'failed');
    const final = store.get(goal.id);
    expect(final?.errorText).toBe("Stopped at the goal's cost cap: spent $1.32 of $1.00.");
    expect(final?.errorText).not.toMatch(/Aborted|Planning/);
    expect(store.getEvents(goal.id).some((e) => e.payload.code === 'budget_exceeded')).toBe(true);
  });

  it('the cap counts earlier attempts: three attempts at $3 each stop in the second, at $6 of $5', async () => {
    // Live goal g_a93bc9c5e07e406e: attempts of $3.98, $1.37 and $2.51 each stayed under a $5 cap that was
    // compared per attempt, so the goal spent $8.41. The cap is the goal's, so attempt 2 now stops at it.
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'T',
      goalText: 'do',
      maxCostUsd: 5,
      maxAttempts: 3,
    });
    let attempts = 0;
    const runner = new GoalRunner({
      store,
      judgeCheck: failJudge('the junit report is missing'),
      runAttempt: async function* (_sk: string, _m: string, opts: { abortSignal: AbortSignal }) {
        attempts++;
        yield usage(3);
        if (opts.abortSignal.aborted) {
          yield { type: 'error', error: 'Aborted', code: 'aborted' } as AgentEvent;
          return;
        }
        yield { type: 'done', text: 'tried', turnCount: 1 } as AgentEvent;
      },
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'failed');
    expect(attempts).toBe(2);
    expect(store.get(goal.id)?.errorText).toBe(
      "Stopped at the goal's cost cap: spent $6.00 of $5.00.",
    );
  });

  it('a goal under its cap is untouched', async () => {
    const goal = make(5);
    const runner = new GoalRunner({
      store,
      judgeCheck: passJudge,
      runAttempt: async function* () {
        yield usage(0.5);
        yield { type: 'done', text: 'ok', turnCount: 1 } as AgentEvent;
      },
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');
    expect(store.get(goal.id)?.errorText ?? null).toBeNull();
  });
});
