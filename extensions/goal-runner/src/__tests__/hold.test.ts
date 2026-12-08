import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, GoalStore } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner } from '../index';

// A hold parks a live run as `interrupted` without judging it or spending an attempt: the owner of the
// goal (a mission, here) asked it to wait. `resume` re-enters the SAME attempt. Enforcers: `RunController.hold`
// and `GoalRunner.hold` (../hold, ../index), and the `mission_not_actionable` check in `runAttemptLoop`.

const REFUSAL = 'out of mission grant: mission_not_actionable:mission_paused';

const waitForAbort = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const makeGoal = (store: GoalStore) =>
  store.create({
    userId: 'u',
    personalityId: 'p',
    origin: 'mission:m1',
    title: 't',
    goalText: 'g',
  });

const refusedCall = (id: string): AgentEvent[] => [
  { type: 'tool_start', toolCallId: id, toolName: 'terminal', args: {} },
  {
    type: 'tool_end',
    toolCallId: id,
    toolName: 'terminal',
    ok: false,
    error: REFUSAL,
    durationMs: 1,
  },
];

describe('GoalRunner - hold and resume', () => {
  let store: SQLiteGoalStore;
  const runners: GoalRunner[] = [];

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });

  afterEach(async () => {
    for (const r of runners.splice(0)) await r.shutdown();
    store.close();
  });

  it('holds a live run: interrupted, no attempt judged or failed, and the same attempt resumes', async () => {
    const hooks = new DefaultHookRegistry();
    const failed = vi.fn(async () => {});
    hooks.registerVoid('goal_failed', failed);
    const judge = vi.fn(async () => ({ pass: true, evidence: 'ok' }));
    const sessions: string[] = [];
    let call = 0;
    const runAttempt = async function* (
      sessionKey: string,
      _message: string,
      opts: { abortSignal: AbortSignal },
    ): AsyncGenerator<AgentEvent> {
      sessions.push(sessionKey);
      call += 1;
      if (call === 1) {
        yield { type: 'text_delta', text: 'working' };
        await waitForAbort(opts.abortSignal);
        yield { type: 'error', error: 'Aborted', code: 'aborted' };
        return;
      }
      yield { type: 'text_delta', text: 'done' };
      yield { type: 'done', text: 'done', turnCount: 1 };
    };
    const runner = new GoalRunner({ store, hooks, judgeCheck: judge, runAttempt });
    runners.push(runner);
    const goal = makeGoal(store);
    await runner.startGoal(goal.id);
    await waitFor(() => sessions.length === 1, 'the first attempt to start');

    expect(runner.hold(goal.id, 'the mission is paused')).toBe(true);
    await waitFor(() => store.get(goal.id)?.status === 'interrupted', 'the goal to be held');

    expect(store.get(goal.id)?.errorText).toBe('Held: the mission is paused');
    expect(store.getAttempts(goal.id)).toHaveLength(1);
    expect(judge).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    // Holding a goal that has no live run here is a no-op.
    expect(runner.hold(goal.id, 'again')).toBe(false);

    expect(await runner.resume(goal.id)).toBe(true);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'the resumed goal to finish');

    expect(sessions).toHaveLength(2);
    expect(sessions[1]).toBe(sessions[0]);
    expect(store.getAttempts(goal.id)).toHaveLength(1);
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it('parks on a mission_not_actionable refusal instead of verifying or failing the attempt', async () => {
    const hooks = new DefaultHookRegistry();
    const failed = vi.fn(async () => {});
    hooks.registerVoid('goal_failed', failed);
    const judge = vi.fn(async () => ({ pass: false, evidence: 'nothing done' }));
    const calls: string[] = [];
    const runAttempt = async function* (_sk: string, message: string): AsyncGenerator<AgentEvent> {
      calls.push(message);
      yield* refusedCall('t1');
      yield* refusedCall('t2');
      yield* refusedCall('t3');
      yield { type: 'done', text: 'could not act', turnCount: 3 };
    };
    const runner = new GoalRunner({ store, hooks, judgeCheck: judge, runAttempt });
    runners.push(runner);
    const goal = makeGoal(store);
    await runner.startGoal(goal.id);
    await runner.whenIdle();

    const parked = store.get(goal.id);
    expect(parked?.status).toBe('interrupted');
    expect(parked?.errorText).toMatch(/^Held: .*mission_not_actionable:mission_paused/);
    // No recovery turn, no judge, no failed attempt, no goal_failed.
    expect(calls).toHaveLength(1);
    expect(judge).not.toHaveBeenCalled();
    expect(store.getAttempts(goal.id)).toHaveLength(1);
    expect(failed).not.toHaveBeenCalled();
  });
});
