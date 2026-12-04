// Plan 08 Task 0.12 (plan 07 Task 6.1) — the goal workspace port: the runner
// tells the workspace owner when a goal run starts, parks and ends, a port
// failure never fails the goal, and the cost ceiling counts compute too.

import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AcceptanceSpec, AgentEvent, GoalStatus, GoalStore } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner, type GoalWorkspacePort, workspaceEventFor } from '../index';
import { failJudge, passJudge } from './helpers/judges';

type Call = [string, ...unknown[]];

function recordingPort(opts: { compute?: number; throws?: boolean } = {}) {
  const calls: Call[] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
      if (opts.throws) throw new Error(`port ${name} exploded`);
    };
  const port: GoalWorkspacePort = {
    prefetch: record('prefetch'),
    parked: record('parked'),
    ended: record('ended'),
    interrupted: record('interrupted'),
    ...(opts.compute !== undefined ? { computeCostUsd: () => opts.compute ?? 0 } : {}),
  };
  return { port, calls };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function turn(...events: AgentEvent[]) {
  return async function* (): AsyncGenerator<AgentEvent> {
    for (const e of events) yield e;
  };
}

const done = (text: string): AgentEvent => ({ type: 'done', text, turnCount: 1 });

function parked() {
  return async function* (
    _sk: string,
    _fm: string,
    opts: { abortSignal: AbortSignal },
  ): AsyncGenerator<AgentEvent> {
    yield { type: 'text_delta', text: 'working' };
    await waitForAbort(opts.abortSignal);
    yield { type: 'error', error: 'Aborted', code: 'aborted' };
  };
}

function makeGoal(
  store: GoalStore,
  extra: { maxCostUsd?: number; acceptanceCriteria?: AcceptanceSpec; maxAttempts?: number } = {},
) {
  return store.create({
    userId: 'u',
    personalityId: 'p',
    origin: 'cli',
    title: 't',
    goalText: 'g',
    ...extra,
  });
}

const status = (store: GoalStore, id: string, s: GoalStatus) => () => store.get(id)?.status === s;

describe('GoalRunner — workspace port', () => {
  let store: SQLiteGoalStore;
  const runners: GoalRunner[] = [];

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });

  afterEach(async () => {
    for (const r of runners.splice(0)) await r.shutdown();
    store.close();
  });

  function runner(cfg: ConstructorParameters<typeof GoalRunner>[0]) {
    // Goals here have no criteria: judge every one met so the runs complete.
    const r = new GoalRunner({ judgeCheck: passJudge, ...cfg });
    runners.push(r);
    return r;
  }

  it('startGoal prefetches after the claim, with the run lease, and completed → ended', async () => {
    const { port, calls } = recordingPort();
    const r = runner({ store, workspace: port, runAttempt: turn(done('ok')) });
    const goal = makeGoal(store);
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'completed'), 'completed');
    expect(calls[0]?.[0]).toBe('prefetch');
    expect(calls[0]?.[1]).toBe(goal.id);
    expect(typeof calls[0]?.[2]).toBe('string');
    expect(calls).toContainEqual(['ended', goal.id, 'completed']);
  });

  it('failed → ended(failed); resume prefetches with the NEW lease', async () => {
    const { port, calls } = recordingPort();
    let n = 0;
    const r = runner({
      store,
      workspace: port,
      runAttempt: async function* () {
        n += 1;
        if (n === 1) yield { type: 'error', error: 'boom', code: 'tool_failed' } as AgentEvent;
        else yield done('ok');
      },
    });
    const goal = makeGoal(store);
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'failed'), 'failed');
    expect(calls).toContainEqual(['ended', goal.id, 'failed']);
    const firstLease = calls.find((c) => c[0] === 'prefetch')?.[2];

    expect(await r.resume(goal.id)).toBe(true);
    await waitFor(status(store, goal.id, 'completed'), 'completed after resume');
    const prefetches = calls.filter((c) => c[0] === 'prefetch');
    expect(prefetches).toHaveLength(2);
    expect(prefetches[1]?.[2]).not.toBe(firstLease);
  });

  it('exhausted → ended(exhausted)', async () => {
    const { port, calls } = recordingPort();
    const r = runner({
      store,
      workspace: port,
      // The default pass-all judge would meet the check; this goal must miss.
      judgeCheck: failJudge('no unicorn'),
      runAttempt: turn(done('nothing useful')),
    });
    const goal = makeGoal(store, {
      maxAttempts: 1,
      acceptanceCriteria: {
        checks: [{ id: 'c', description: 'the output names a unicorn' }],
        rubric: [],
        threshold: 1,
      },
    });
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'exhausted'), 'exhausted');
    expect(calls).toContainEqual(['ended', goal.id, 'exhausted']);
  });

  it('cancel → parked(cancelled)', async () => {
    const { port, calls } = recordingPort();
    const r = runner({ store, workspace: port, runAttempt: parked() });
    const goal = makeGoal(store);
    await r.startGoal(goal.id);
    await new Promise((res) => setTimeout(res, 20));
    expect(r.cancel(goal.id)).toBe(true);
    expect(calls).toContainEqual(['parked', goal.id, 'cancelled']);
  });

  it('shutdown → parked(shutdown) for every active run', async () => {
    const { port, calls } = recordingPort();
    const r = runner({ store, workspace: port, runAttempt: parked() });
    const a = makeGoal(store);
    const b = makeGoal(store);
    await r.startGoal(a.id);
    await r.startGoal(b.id);
    await new Promise((res) => setTimeout(res, 20));
    await r.shutdown();
    expect(store.get(a.id)?.status).toBe('interrupted');
    expect(calls).toContainEqual(['parked', a.id, 'shutdown']);
    expect(calls).toContainEqual(['parked', b.id, 'shutdown']);
  });

  it('LLM $0.40 + compute $0.15 > max $0.50 → budget_exceeded naming both, and parked(budget)', async () => {
    const { port, calls } = recordingPort({ compute: 0.15 });
    const r = runner({
      store,
      workspace: port,
      runAttempt: async function* (_sk, _fm, opts) {
        yield { type: 'text_delta', text: 'partial' };
        yield { type: 'usage', inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.4 };
        await waitForAbort(opts.abortSignal);
      },
    });
    const goal = makeGoal(store, { maxCostUsd: 0.5 });
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'interrupted'), 'interrupted');
    const final = store.get(goal.id);
    expect(final?.errorText).toContain('LLM $0.40');
    expect(final?.errorText).toContain('compute $0.15');
    expect(final?.errorText).toContain('max $0.50');
    expect(
      store
        .getEvents(goal.id)
        .some((e) => e.eventType === 'error' && e.payload.code === 'budget_exceeded'),
    ).toBe(true);
    expect(calls).toContainEqual(['parked', goal.id, 'budget']);
  });

  it('LLM $0.40 alone stays under max $0.50 without compute', async () => {
    const { port } = recordingPort({ compute: 0 });
    const r = runner({
      store,
      workspace: port,
      runAttempt: turn(
        { type: 'usage', inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.4 },
        done('ok'),
      ),
    });
    const goal = makeGoal(store, { maxCostUsd: 0.5 });
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'completed'), 'completed');
  });

  it('a port that throws on every call never fails the goal', async () => {
    const { port, calls } = recordingPort({ throws: true });
    const r = runner({ store, workspace: port, runAttempt: turn(done('ok')) });
    const goal = makeGoal(store);
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'completed'), 'completed');
    expect(calls.map((c) => c[0])).toEqual(['prefetch', 'ended']);
  });

  it('a port whose promise rejects never fails the goal', async () => {
    const calls: string[] = [];
    const reject = (name: string) => async () => {
      calls.push(name);
      throw new Error('nope');
    };
    const r = runner({
      store,
      workspace: {
        prefetch: reject('prefetch'),
        parked: reject('parked'),
        ended: reject('ended'),
        interrupted: reject('interrupted'),
        computeCostUsd: () => {
          throw new Error('no meter');
        },
      },
      runAttempt: turn(done('ok')),
    });
    const goal = makeGoal(store, { maxCostUsd: 1 });
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'completed'), 'completed');
    expect(calls).toEqual(['prefetch', 'ended']);
  });

  it('recoverOrphans → interrupted(goalId) for each goal it interrupted', () => {
    const { port, calls } = recordingPort();
    const r = runner({ store, workspace: port, staleMs: -1 });
    const goal = makeGoal(store);
    store.claimGoal(goal.id, 'dead-runner:1');
    r.recoverOrphans();
    expect(store.get(goal.id)?.status).toBe('interrupted');
    expect(calls).toEqual([['interrupted', goal.id]]);
  });

  it('without a port every path runs as before (no calls, no throw)', async () => {
    const r = runner({ store, runAttempt: turn(done('ok')) });
    const goal = makeGoal(store);
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'completed'), 'completed');
  });
});

describe('workspaceEventFor', () => {
  it('maps each status write to the port call it owes', () => {
    const quiet = { shuttingDown: false };
    expect(workspaceEventFor('needs_clarification', quiet)).toEqual({ parked: 'clarification' });
    expect(workspaceEventFor('cancelled', quiet)).toEqual({ parked: 'cancelled' });
    expect(workspaceEventFor('completed', quiet)).toEqual({ ended: 'completed' });
    expect(workspaceEventFor('exhausted', quiet)).toEqual({ ended: 'exhausted' });
    expect(workspaceEventFor('failed', quiet)).toEqual({ ended: 'failed' });
    expect(workspaceEventFor('interrupted', { shuttingDown: true })).toEqual({
      parked: 'shutdown',
    });
    expect(
      workspaceEventFor('interrupted', { shuttingDown: false, errorText: 'Budget limit reached' }),
    ).toEqual({ parked: 'budget' });
    expect(workspaceEventFor('interrupted', { ...quiet, errorText: 'Turn limit reached' })).toBe(
      null,
    );
    for (const s of ['running', 'planning', 'judging', 'retrying'] as const) {
      expect(workspaceEventFor(s, quiet)).toBe(null);
    }
  });
});

// S1 — command checks run through the injected executor, bound to the goal's
// own personality and (plan 08 Task 0.12) the goal's id, so the executor can
// run the check in the goal's workspace; the runner has no shell of its own.
describe('GoalRunner — acceptance-check executor', () => {
  it('hands each command check to execAcceptanceCheck with the goal personality and id', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = makeGoal(store, {
      acceptanceCriteria: {
        checks: [{ id: 'c1', description: 'tests pass', command: 'pnpm test' }],
        rubric: [],
        threshold: 0,
      },
    });
    const execAcceptanceCheck = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const runner = new GoalRunner({ store, execAcceptanceCheck, runAttempt: turn(done('done')) });
    await runner.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'completed'), 'completed');
    expect(execAcceptanceCheck).toHaveBeenCalledWith('pnpm test', {
      personalityId: 'p',
      goalId: goal.id,
    });
    await runner.shutdown();
    store.close();
  });
});
