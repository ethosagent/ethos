import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, GoalStatus, GoalStore, SteerSink } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { askGoal, findAnswer, formatQuestion } from '../ask';
import { GoalRunner } from '../index';
import { passJudge } from './helpers/judges';

/** Judges every goal met: these tests exercise run mechanics, not the judge. */

async function waitForStatus(store: GoalStore, id: string, status: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (store.get(id)?.status === status) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`Timed out waiting for goal ${id} to reach status "${status}"`);
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function makeGoal(store: GoalStore, extra: { maxCostUsd?: number; maxAttempts?: number } = {}) {
  return store.create({
    userId: 'user-1',
    personalityId: 'tester',
    origin: 'cli',
    title: 'Test goal',
    goalText: 'Do the thing',
    ...extra,
  });
}

const newQid = () => 'q_1';

describe('askGoal against a real GoalRunner', () => {
  let store: SQLiteGoalStore;

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });

  it('reaches the live attempt ArraySteerSink as [USER STEER] [QUESTION q_1] and records one steer event', async () => {
    const goal = makeGoal(store);
    let sink: SteerSink | undefined;
    const runner = new GoalRunner({
      store,
      runAttempt: async function* (
        _sk,
        _fm,
        opts: { abortSignal: AbortSignal; steerSink?: SteerSink },
      ) {
        sink = opts.steerSink;
        yield { type: 'text_delta', text: 'x' } satisfies AgentEvent;
        await waitForAbort(opts.abortSignal);
      },
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'running');
    await new Promise((r) => setTimeout(r, 20));

    const r = askGoal((id, m) => runner.steer(id, m), store, goal.id, 'where?', { newQid });
    expect(r).toEqual({ ok: true, qid: 'q_1' });
    expect(sink?.drain()).toEqual([`[USER STEER] ${formatQuestion('q_1', 'where?')}`]);
    expect(store.getEvents(goal.id).filter((e) => e.eventType === 'steer')).toHaveLength(1);
    runner.cancel(goal.id);
  });

  it('between attempts the question lands in queuedSteers and the next attempt first message', async () => {
    const goal = makeGoal(store, { maxAttempts: 3 });
    const calls: string[] = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { DefaultHookRegistry } = await import('@ethosagent/core');
    const hooks = new DefaultHookRegistry();
    hooks.registerClaiming('before_goal_complete', async () => {
      await gate;
      return { handled: true, reason: 'needs work' };
    });
    const scripts: AgentEvent[][] = [
      [
        { type: 'tool_start', toolCallId: 't1', toolName: 'goal_complete', args: { summary: 's' } },
        { type: 'tool_end', toolCallId: 't1', toolName: 'goal_complete', ok: true, durationMs: 1 },
        { type: 'done', text: 'one', turnCount: 1 },
      ],
      [{ type: 'done', text: 'two', turnCount: 1 }],
    ];
    const runner = new GoalRunner({
      judgeCheck: passJudge,
      store,
      hooks,
      runAttempt: ((_sk: string, fm: string) => {
        const events = scripts[calls.length] ?? [];
        calls.push(fm);
        return (async function* () {
          for (const e of events) yield e;
        })();
      }) as never,
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'judging');

    expect(askGoal((id, m) => runner.steer(id, m), store, goal.id, 'status?', { newQid })).toEqual({
      ok: true,
      qid: 'q_1',
    });
    release?.();
    await waitForStatus(store, goal.id, 'completed');
    expect(calls[1]).toContain(`[USER STEER] ${formatQuestion('q_1', 'status?')}`);
  });

  it.each<GoalStatus>(['completed', 'needs_clarification', 'cancelled'])(
    'a %s goal answers goal-not-running and appends no event',
    (status) => {
      const goal = makeGoal(store);
      store.updateStatus(goal.id, status);
      const before = store.getEvents(goal.id).length;
      const runner = new GoalRunner({ store });
      expect(runner.ask(goal.id, 'hi?')).toEqual({ ok: false, reason: 'goal-not-running' });
      expect(store.getEvents(goal.id)).toHaveLength(before);
    },
  );

  it('a second ask while the first is unanswered returns question-pending and does not steer', async () => {
    const goal = makeGoal(store);
    const runner = new GoalRunner({
      store,
      runAttempt: async function* (_sk, _fm, opts: { abortSignal: AbortSignal }) {
        await waitForAbort(opts.abortSignal);
        yield { type: 'text_delta', text: '' } satisfies AgentEvent;
      },
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'running');
    const first = runner.ask(goal.id, 'one?');
    expect(first.ok).toBe(true);
    const steers = () => store.getEvents(goal.id).filter((e) => e.eventType === 'steer').length;
    expect(steers()).toBe(1);
    expect(runner.ask(goal.id, 'two?')).toEqual({
      ok: false,
      reason: 'question-pending',
      qid: first.ok ? first.qid : '',
    });
    expect(steers()).toBe(1);
    runner.cancel(goal.id);
  });

  it('routes the scripted ANSWER back and charges the turn usage to the goal', async () => {
    const goal = makeGoal(store);
    let proceed: (() => void) | undefined;
    const answered = new Promise<void>((r) => {
      proceed = r;
    });
    const runner = new GoalRunner({
      judgeCheck: passJudge,
      store,
      runAttempt: async function* (_sk, _fm, opts: { steerSink?: SteerSink }) {
        await answered;
        const seen = opts.steerSink?.drain() ?? [];
        expect(seen[0]).toContain('[QUESTION q_1]');
        yield { type: 'text_delta', text: 'ANSWER q_1: it is in /work/out' } satisfies AgentEvent;
        yield { type: 'usage', inputTokens: 10, outputTokens: 5, estimatedCostUsd: 0.02 };
        yield { type: 'done', text: 'ANSWER q_1: it is in /work/out', turnCount: 1 };
      },
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'running');
    const r = askGoal((id, m) => runner.steer(id, m), store, goal.id, 'where?', { newQid });
    expect(r.ok).toBe(true);
    proceed?.();
    await waitForStatus(store, goal.id, 'completed');

    expect(findAnswer(store.getEvents(goal.id), 'q_1')).toBe('it is in /work/out');
    expect(runner.answer(goal.id, 'q_1')).toBe('it is in /work/out');
    expect(store.get(goal.id)?.costUsd).toBeCloseTo(0.02);
  });

  it('with a tiny maxCostUsd the goal parks and the question stays unanswered', async () => {
    const goal = makeGoal(store, { maxCostUsd: 0.01 });
    const runner = new GoalRunner({
      store,
      runAttempt: async function* (_sk, _fm, opts: { abortSignal: AbortSignal }) {
        yield { type: 'usage', inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.5 };
        await waitForAbort(opts.abortSignal);
      },
    });
    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'interrupted');
    expect(runner.ask(goal.id, 'late?')).toEqual({ ok: false, reason: 'goal-not-running' });
    expect(runner.answer(goal.id, 'q_1')).toBeNull();
  });
});
