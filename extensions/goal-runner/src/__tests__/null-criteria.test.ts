// A goal with `acceptanceCriteria: null` (the `/goal <text>` quick path) is
// judged like an empty spec (basis-existing-issues D3): through the implicit
// goal check, fail-closed with no judge wired. Enforced by `judgeAttempt` in
// ../index.ts.
import { activeUsageScope } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent } from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner } from '../index';

function attempt(text: string) {
  return async function* (): AsyncGenerator<AgentEvent> {
    yield { type: 'done', text, turnCount: 1 };
  };
}

async function waitForStatus(store: SQLiteGoalStore, id: string, status: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (store.get(id)?.status === status) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`Timed out waiting for goal ${id} to reach "${status}"`);
}

describe('GoalRunner — null acceptanceCriteria is judged', () => {
  let store: SQLiteGoalStore;

  const makeGoal = (maxAttempts?: number) =>
    store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    });

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });

  it('null criteria + judge says met → completed', async () => {
    const goal = makeGoal();
    expect(goal.acceptanceCriteria).toBeNull();
    const judgeCheck = vi.fn().mockResolvedValue({ pass: true, evidence: 'done' });
    const runner = new GoalRunner({ store, judgeCheck, runAttempt: attempt('output') });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    expect(judgeCheck).toHaveBeenCalledTimes(1);
    expect(judgeCheck.mock.calls[0]?.[0]).toMatchObject({ goalText: 'Do the thing' });
  });

  it('null criteria + judge says not met → retrying, not completed', async () => {
    const goal = makeGoal(2);
    const judgeCheck = vi.fn().mockResolvedValue({ pass: false, evidence: 'not yet' });
    const runner = new GoalRunner({ store, judgeCheck, runAttempt: attempt('output') });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'exhausted');

    expect(judgeCheck).toHaveBeenCalledTimes(2);
    expect(store.getAttempts(goal.id)).toHaveLength(2);
    expect(store.get(goal.id)?.status).not.toBe('completed');
  });

  it('null criteria + no judge wired → not completed (fail-closed)', async () => {
    const goal = makeGoal(2);
    const runner = new GoalRunner({ store, runAttempt: attempt('The goal is fully achieved.') });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'exhausted');

    expect(store.getAttempts(goal.id)[0]?.verdict?.score).toBe(0);
    expect(store.get(goal.id)?.status).not.toBe('completed');
  });

  it('a null-criteria goal judges inside a usage scope attributed to the goal', async () => {
    const goal = makeGoal();
    const seen: unknown[] = [];
    const runner = new GoalRunner({
      store,
      judgeCheck: async () => {
        seen.push(activeUsageScope()?.attribution);
        return { pass: true, evidence: 'ok' };
      },
      runAttempt: attempt('output'),
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    expect(seen).toEqual([{ sourceRef: goal.id, personalityId: goal.personalityId }]);
  });
});
