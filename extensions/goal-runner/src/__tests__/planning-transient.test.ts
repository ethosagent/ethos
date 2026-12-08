import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, GoalStore } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { GoalRunner } from '../index';
import { passJudge } from './helpers/judges';

async function waitForStatus(store: GoalStore, id: string, status: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (store.get(id)?.status === status) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(
    `Timed out waiting for goal ${id} to reach "${status}": ${store.get(id)?.status}`,
  );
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

describe('GoalRunner planning phase: transient provider errors', () => {
  let store: SQLiteGoalStore;
  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });

  it('retries a transient stream error once in the same plan session, then proceeds', async () => {
    const goal = makeGoal(store);
    const calls: Array<{ sessionKey: string; prompt: string }> = [];
    const sleeps: number[] = [];
    const runner = new GoalRunner({
      judgeCheck: passJudge,
      store,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      runPlan: async function* (sessionKey: string, prompt: string): AsyncGenerator<AgentEvent> {
        calls.push({ sessionKey, prompt });
        if (calls.length === 1) {
          yield {
            type: 'error',
            error: 'Codex Responses API stream error: no detail',
            code: 'llm_error',
          };
          return;
        }
        yield { type: 'text_delta', text: 'PLAN' };
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    expect(calls).toHaveLength(2);
    expect(calls[1]?.sessionKey).toBe(calls[0]?.sessionKey);
    expect(calls[1]?.prompt).toContain('Continue');
    expect(sleeps).toEqual([2_000]);
    expect(store.get(goal.id)?.planMd).toBe('PLAN');
    expect(store.getEvents(goal.id).map((e) => e.eventType)).toContain('plan_ready');
  });

  it('fails the goal once the bounded retries are exhausted', async () => {
    const goal = makeGoal(store);
    let calls = 0;
    const runner = new GoalRunner({
      judgeCheck: passJudge,
      store,
      sleepFn: async () => {},
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        calls++;
        yield {
          type: 'error',
          error: 'Codex Responses API stream error: no detail',
          code: 'llm_error',
        };
      },
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'failed');
    expect(calls).toBe(4);
  });

  it('a non-transient planning error fails at once, no retry', async () => {
    const goal = makeGoal(store);
    let calls = 0;
    const runner = new GoalRunner({
      judgeCheck: passJudge,
      store,
      sleepFn: async () => {},
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        calls++;
        yield {
          type: 'error',
          error: 'Codex Responses API response failed (invalid_prompt): rejected',
          code: 'llm_error',
        };
      },
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'failed');
    expect(calls).toBe(1);
    expect(store.get(goal.id)?.errorText).toContain('Planning failed');
  });
});
