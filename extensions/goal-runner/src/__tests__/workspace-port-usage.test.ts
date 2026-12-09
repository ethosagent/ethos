// Plan 07 D14 / Task 9.1 (sandbox closeout T3): one `usage` goal event
// { source: 'sandbox', activeSeconds, costUsd } per attempt end, cumulative and only when changed.
// Enforcer: GoalWorkspaceHooks.recordUsage (src/workspace-port.ts).

import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AcceptanceSpec, AgentEvent, GoalStatus, GoalStore } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GoalRunner, type GoalWorkspacePort } from '../index';
import { GoalWorkspaceHooks } from '../workspace-port';
import { passJudge } from './helpers/judges';

function port(opts: { cost?: number; secs?: number } = {}): GoalWorkspacePort {
  return {
    prefetch: () => {},
    parked: () => {},
    ended: () => {},
    interrupted: () => {},
    ...(opts.cost !== undefined ? { computeCostUsd: () => opts.cost ?? 0 } : {}),
    ...(opts.secs !== undefined ? { activeSeconds: () => opts.secs ?? 0 } : {}),
  };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const status = (store: GoalStore, id: string, s: GoalStatus) => () => store.get(id)?.status === s;
const sandboxUsage = (store: GoalStore, id: string) =>
  store.getEvents(id).filter((e) => e.eventType === 'usage' && e.payload.source === 'sandbox');
const CRITERIA: AcceptanceSpec = {
  checks: [{ id: 'c', description: 'the output names a unicorn' }],
  rubric: [],
  threshold: 1,
};

describe('GoalRunner: sandbox usage event', () => {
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
    const r = new GoalRunner(cfg);
    runners.push(r);
    return r;
  }
  const llm = async function* (): AsyncGenerator<AgentEvent> {
    yield { type: 'usage', inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.4 };
    yield { type: 'done', text: 'ok', turnCount: 1 };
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

  it('a port reporting $0.15 and 42 s yields exactly one sandbox usage event', async () => {
    const r = runner({
      judgeCheck: passJudge,
      store,
      workspace: port({ cost: 0.15, secs: 42 }),
      runAttempt: llm,
    });
    const goal = goalOf();
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'completed'), 'completed');
    const ev = sandboxUsage(store, goal.id);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.payload).toEqual({ source: 'sandbox', costUsd: 0.15, activeSeconds: 42 });
  });

  // A mission hold settles at goal.costUsd, so the workspace's compute is part of it (goal-cost.ts).
  it('goal.costUsd is the LLM sum plus the compute spend', async () => {
    const r = runner({
      judgeCheck: passJudge,
      store,
      workspace: port({ cost: 0.15, secs: 42 }),
      runAttempt: llm,
    });
    const goal = goalOf();
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'completed'), 'completed');
    expect(store.get(goal.id)?.costUsd).toBeCloseTo(0.55, 10);
  });

  it('an unchanged second status write (judging then exhausted) emits nothing more', async () => {
    const r = runner({
      store,
      workspace: port({ cost: 0.15, secs: 42 }),
      runAttempt: async function* () {
        yield { type: 'done', text: 'nothing useful', turnCount: 1 };
      },
    });
    const goal = goalOf({ maxAttempts: 1, acceptanceCriteria: CRITERIA });
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'exhausted'), 'exhausted');
    expect(sandboxUsage(store, goal.id)).toHaveLength(1);
  });

  it('no port, or a port reporting nothing, writes no sandbox usage event', async () => {
    const a = runner({ judgeCheck: passJudge, store, runAttempt: llm });
    const g1 = goalOf();
    await a.startGoal(g1.id);
    await waitFor(status(store, g1.id, 'completed'), 'completed');
    expect(sandboxUsage(store, g1.id)).toHaveLength(0);

    const b = runner({
      judgeCheck: passJudge,
      store,
      workspace: port({ cost: 0, secs: 0 }),
      runAttempt: llm,
    });
    const g2 = goalOf();
    await b.startGoal(g2.id);
    await waitFor(status(store, g2.id, 'completed'), 'completed');
    expect(sandboxUsage(store, g2.id)).toHaveLength(0);
  });

  it('a throwing port reading never fails the goal', async () => {
    const bad: GoalWorkspacePort = {
      ...port(),
      computeCostUsd: () => {
        throw new Error('boom');
      },
    };
    const r = runner({ judgeCheck: passJudge, store, workspace: bad, runAttempt: llm });
    const goal = goalOf();
    await r.startGoal(goal.id);
    await waitFor(status(store, goal.id, 'completed'), 'completed');
    expect(sandboxUsage(store, goal.id)).toHaveLength(0);
  });
});

describe('GoalWorkspaceHooks: lastUsage pruning', () => {
  const TERMINAL: GoalStatus[] = ['completed', 'failed', 'exhausted', 'cancelled'];
  for (const terminal of TERMINAL) {
    it(`a ${terminal} goal's stamp is dropped, so a later identical write records again`, () => {
      const writes: string[] = [];
      const hooks = new GoalWorkspaceHooks({ workspace: port({ cost: 0.1, secs: 5 }) }, {
        appendEvent: (id: string) => void writes.push(id),
      } as never);
      hooks.statusWritten('g', 'judging', null, false);
      hooks.statusWritten('g', 'judging', null, false);
      expect(writes).toHaveLength(1); // an unchanged total is not written twice
      hooks.statusWritten('g', terminal, null, false);
      hooks.statusWritten('g', terminal, null, false);
      // the terminal write finds the stamp unchanged (no event), then prunes it; the next
      // identical write has no stamp left and records again
      expect(writes).toHaveLength(2);
    });
  }
});
