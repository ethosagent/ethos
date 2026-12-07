// Plan missions Task 2.5a: `GoalRunnerConfig.onGoalEnded` fires once per terminal transition
// (completed, exhausted, failed, cancelled), after the status write has applied, and a throwing
// callback never breaks the runner.

import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type {
  AcceptanceSpec,
  AgentEvent,
  Goal,
  GoalStatus,
  GoalStore,
  Logger,
  VerificationLevel,
} from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner } from '../index';
import { failJudge, passJudge } from './helpers/judges';

type Ended = [Goal, GoalStatus, VerificationLevel | null];

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const done = (text: string): AgentEvent => ({ type: 'done', text, turnCount: 1 });
const turn = (...events: AgentEvent[]) =>
  async function* (): AsyncGenerator<AgentEvent> {
    for (const e of events) yield e;
  };
const parked = () =>
  async function* (
    _sk: string,
    _fm: string,
    opts: { abortSignal: AbortSignal },
  ): AsyncGenerator<AgentEvent> {
    yield { type: 'text_delta', text: 'working' };
    await new Promise<void>((r) => opts.abortSignal.addEventListener('abort', () => r()));
    yield { type: 'error', error: 'Aborted', code: 'aborted' };
  };

const CRITERIA: AcceptanceSpec = {
  checks: [{ id: 'c', description: 'the output names a unicorn' }],
  rubric: [],
  threshold: 1,
};

function makeGoal(store: GoalStore, extra: { maxAttempts?: number; criteria?: boolean } = {}) {
  return store.create({
    userId: 'u',
    personalityId: 'p',
    origin: 'mission:m1',
    title: 't',
    goalText: 'g',
    ...(extra.maxAttempts !== undefined ? { maxAttempts: extra.maxAttempts } : {}),
    ...(extra.criteria ? { acceptanceCriteria: CRITERIA } : {}),
  });
}

describe('GoalRunner onGoalEnded', () => {
  let store: SQLiteGoalStore;
  const runners: GoalRunner[] = [];
  const ended: Ended[] = [];

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    ended.length = 0;
  });
  afterEach(async () => {
    for (const r of runners.splice(0)) await r.shutdown();
    store.close();
  });

  function runner(cfg: ConstructorParameters<typeof GoalRunner>[0]) {
    const r = new GoalRunner({
      judgeCheck: passJudge,
      onGoalEnded: (goal, status, level) => ended.push([goal, status, level]),
      ...cfg,
    });
    runners.push(r);
    return r;
  }

  it('onGoalEnded fires once, with the terminal status, after a completed run', async () => {
    const r = runner({ store, runAttempt: turn(done('ok')) });
    const goal = makeGoal(store);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    await waitFor(() => ended.length > 0, 'callback');
    await new Promise((res) => setTimeout(res, 30));
    expect(ended).toHaveLength(1);
    const [g, status, level] = ended[0] as Ended;
    expect(g.id).toBe(goal.id);
    expect(g.origin).toBe('mission:m1');
    expect(status).toBe('completed');
    expect(g.status).toBe('completed');
    expect(level).toBe(store.get(goal.id)?.verificationLevel ?? null);
  });

  it('fires once across retries: only the last attempt ends the goal', async () => {
    let judged = 0;
    const r = runner({
      store,
      runAttempt: turn(done('try')),
      judgeCheck: async () => {
        judged += 1;
        return judged < 3 ? { pass: false, evidence: 'no' } : { pass: true, evidence: 'yes' };
      },
    });
    const goal = makeGoal(store, { maxAttempts: 5, criteria: true });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    await new Promise((res) => setTimeout(res, 30));
    expect(judged).toBe(3);
    expect(ended.map((e) => e[1])).toEqual(['completed']);
  });

  it('fires once with exhausted when the attempts run out', async () => {
    const r = runner({
      store,
      judgeCheck: failJudge('no unicorn'),
      runAttempt: turn(done('nothing useful')),
    });
    const goal = makeGoal(store, { maxAttempts: 2, criteria: true });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'exhausted', 'exhausted');
    await new Promise((res) => setTimeout(res, 30));
    expect(ended.map((e) => e[1])).toEqual(['exhausted']);
  });

  it('fires once with failed, and again only for the next terminal transition after a resume', async () => {
    let n = 0;
    const r = runner({
      store,
      runAttempt: async function* () {
        n += 1;
        if (n === 1) yield { type: 'error', error: 'boom', code: 'tool_failed' } as AgentEvent;
        else yield done('ok');
      },
    });
    const goal = makeGoal(store);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'failed', 'failed');
    expect(ended.map((e) => e[1])).toEqual(['failed']);
    expect(await r.resume(goal.id)).toBe(true);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(ended.map((e) => e[1])).toEqual(['failed', 'completed']);
  });

  it('fires once with cancelled', async () => {
    const r = runner({ store, runAttempt: parked() });
    const goal = makeGoal(store);
    await r.startGoal(goal.id);
    await new Promise((res) => setTimeout(res, 20));
    expect(r.cancel(goal.id)).toBe(true);
    await new Promise((res) => setTimeout(res, 30));
    expect(ended.map((e) => e[1])).toEqual(['cancelled']);
  });

  it('does not fire for a goal that is only parked or interrupted', async () => {
    const r = runner({ store, runAttempt: parked() });
    const goal = makeGoal(store);
    await r.startGoal(goal.id);
    await new Promise((res) => setTimeout(res, 20));
    await r.shutdown();
    expect(store.get(goal.id)?.status).toBe('interrupted');
    expect(ended).toHaveLength(0);
  });

  it('a throwing callback does not break the runner: the goal still completes and the throw is logged', async () => {
    const warn = vi.fn();
    const logger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
    const calls: string[] = [];
    const r = runner({
      store,
      logger,
      runAttempt: turn(done('ok')),
      onGoalEnded: (goal) => {
        calls.push(goal.id);
        throw new Error('settle exploded');
      },
    });
    const a = makeGoal(store);
    const b = makeGoal(store);
    await r.startGoal(a.id);
    await waitFor(() => store.get(a.id)?.status === 'completed', 'a completed');
    await r.startGoal(b.id);
    await waitFor(() => store.get(b.id)?.status === 'completed', 'b completed');
    expect(calls).toEqual([a.id, b.id]);
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[0])).toContain('onGoalEnded');
  });

  it('a callback that rejects (async) is swallowed too', async () => {
    const r = runner({
      store,
      runAttempt: turn(done('ok')),
      onGoalEnded: (() => Promise.reject(new Error('async boom'))) as unknown as () => void,
    });
    const goal = makeGoal(store);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    await new Promise((res) => setTimeout(res, 30));
    expect(store.get(goal.id)?.status).toBe('completed');
  });
});
