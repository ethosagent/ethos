import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { GoalRunner } from '../index';
import { passJudge } from './helpers/judges';

// MINORS-B (D4 rereview1 #4): `resume()` re-enters `runAttemptLoop` at the SAME attempt n, whose row
// already exists. The attempt opened once, so it records one `attempt_start` (ExecutionGraph draws one
// ATTEMPT node per event; `questionExpired` in ask.ts treats the event as a boundary).
describe('GoalRunner.resume - attempt_start', () => {
  it('does not record a second attempt_start for the attempt it re-enters', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    const runAttempt = async function* (): AsyncGenerator<AgentEvent> {
      yield { type: 'text_delta', text: 'ok' };
      yield { type: 'done', text: 'ok', turnCount: 1 };
    };
    const runner = new GoalRunner({ store, runAttempt, judgeCheck: passJudge });
    await runner.startGoal(goal.id);
    await runner.whenIdle();
    const starts = () => store.getEvents(goal.id).filter((e) => e.eventType === 'attempt_start');
    expect(starts()).toHaveLength(1);

    store.updateStatus(goal.id, 'failed');
    expect(await runner.resume(goal.id)).toBe(true);
    await runner.whenIdle();
    expect(starts().filter((e) => JSON.stringify(e.payload).includes('"attemptN":1'))).toHaveLength(
      1,
    );
    await runner.shutdown();
    store.close();
  });

  // The guard keys on the EVENT: a crash between saveAttempt and appendEvent leaves a row with no
  // attempt_start, and the resume must record it (ExecutionGraph draws no ATTEMPT node otherwise).
  it('records the attempt_start a crash between saveAttempt and appendEvent lost', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    store.saveAttempt({
      goalId: goal.id,
      n: 1,
      sessionKey: `goal:${goal.id}:attempt-1`,
      outputMd: null,
      artifacts: null,
      verdict: null,
      strategyUsed: 'first',
      costUsd: null,
      traceId: null,
      startedAt: Date.now(),
      completedAt: null,
    });
    store.updateStatus(goal.id, 'failed');
    const runAttempt = async function* (): AsyncGenerator<AgentEvent> {
      yield { type: 'done', text: 'ok', turnCount: 1 };
    };
    const runner = new GoalRunner({ store, runAttempt, judgeCheck: passJudge });
    expect(await runner.resume(goal.id)).toBe(true);
    await runner.whenIdle();
    const starts = store.getEvents(goal.id).filter((e) => e.eventType === 'attempt_start');
    expect(starts).toHaveLength(1);
    expect(starts[0]?.payload.attemptN).toBe(1);
    await runner.shutdown();
    store.close();
  });
});
