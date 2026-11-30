import { askGoal, findAnswer } from '@ethosagent/goal-runner';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GOAL_ASK_POLL_MS,
  GOAL_ASK_WAIT_MS,
  type GoalSlashDeps,
  type LoopGoals,
  runGoalSlash,
} from '../goal-slash';

// `/goal ask <id> "<question>"` reuses the executor's `steer` through
// `executor.ask` (GoalRunner.ask → askGoal) and polls the goal's own events.

const c = { reset: '', dim: '', green: '', red: '', yellow: '' };

describe('/goal ask', () => {
  let store: SQLiteGoalStore;
  let printed: string;
  let steerCalls: Array<[string, string]>;
  let goalId: string;

  const goals = (): LoopGoals => ({
    store,
    executor: {
      canExecute: () => true,
      startGoal: async () => {},
      cancel: () => true,
      resume: async () => true,
      steer: () => true,
      ask: (id, text) =>
        askGoal(
          (gid, m) => {
            steerCalls.push([gid, m]);
            store.appendEvent(gid, 'steer', { message: m });
            return true;
          },
          store,
          id,
          text,
          { newQid: () => 'q_1' },
        ),
      answer: (id, qid) => findAnswer(store.getEvents(id), qid),
    },
  });
  const run = (arg: string, askWait?: GoalSlashDeps['askWait']) =>
    runGoalSlash(arg, {
      goals: goals(),
      personalityId: 'p',
      out: (s) => {
        printed += s;
      },
      c,
      askWait,
    });

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    printed = '';
    steerCalls = [];
    goalId = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    }).id;
    store.updateStatus(goalId, 'running');
  });

  afterEach(() => store.close());

  it('pins the wait at 120 s, polled each second', () => {
    expect(GOAL_ASK_WAIT_MS).toBe(120_000);
    expect(GOAL_ASK_POLL_MS).toBe(1000);
  });

  it.each([
    ['quoted', '"where is the output?"'],
    ['single-quoted', "'where is the output?'"],
    ['unquoted', 'where is the output?'],
  ])('parses %s text and steers exactly once', async (_n, q) => {
    await run(`ask ${goalId} ${q}`, { waitMs: 0, pollMs: 1, sleep: async () => {} });
    expect(steerCalls).toHaveLength(1);
    expect(steerCalls[0]?.[0]).toBe(goalId);
    expect(steerCalls[0]?.[1]).toContain('[QUESTION q_1] where is the output? Answer');
  });

  it.each(['ask', `ask ${'abc'}`, 'ask abc   '])('refuses %j with the usage line', async (arg) => {
    await run(arg);
    expect(printed).toContain('Usage: /goal ask <id> "<question>"');
    expect(steerCalls).toHaveLength(0);
  });

  it('prints the answer once the goal replies', async () => {
    let polls = 0;
    await run(`ask ${goalId} "where?"`, {
      waitMs: 10_000,
      pollMs: 1000,
      sleep: async () => {
        polls++;
        if (polls === 2)
          store.appendEvent(goalId, 'turn_text', { text: 'ANSWER q_1: in /work/out' });
      },
    });
    expect(printed).toContain('Answer: in /work/out');
    expect(polls).toBe(2);
    expect(printed).not.toContain('No answer yet');
  });

  it('gives up after the bounded wait with the check-later line', async () => {
    const sleep = vi.fn(async () => {});
    await run(`ask ${goalId} "hello?"`, { waitMs: 3000, pollMs: 1000, sleep });
    expect(printed).toContain('No answer yet; `/goal status` to check later');
    expect(sleep).toHaveBeenCalledTimes(4);
  });

  it('stops waiting when the goal parks (budget) and reports no answer', async () => {
    await run(`ask ${goalId} "hello?"`, {
      waitMs: 120_000,
      pollMs: 1000,
      sleep: async () => {
        store.updateStatus(goalId, 'interrupted');
      },
    });
    expect(printed).toContain('No answer yet');
  });

  it('reports question-pending and a parked goal without steering', async () => {
    await run(`ask ${goalId} "one?"`, { waitMs: 0, pollMs: 1, sleep: async () => {} });
    printed = '';
    await run(`ask ${goalId} "two?"`);
    expect(printed).toContain('Question q_1 is still unanswered');
    store.updateStatus(goalId, 'completed');
    printed = '';
    await run(`ask ${goalId} "three?"`);
    expect(printed).toContain('not running');
    expect(steerCalls).toHaveLength(1);
  });
});
