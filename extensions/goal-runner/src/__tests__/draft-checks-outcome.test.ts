import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, Goal, GoalStatus } from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner, type GoalRunnerConfig } from '../index';
import type { GoalApprovalDecision, GoalVerifierPort } from '../verifier-port';
import { passJudge } from './helpers/judges';

// How a drafting run ENDS (fix round 1 of task POLISH): `draftChecks` answers on the claim, the outcome settles with the
// turn, a refused write is `ended`, and the run is released whatever a store write does. The happy paths are in
// draft-checks.test.ts.

let draftRev = 0;
let proposes = true;

const port = (decision: GoalApprovalDecision): GoalVerifierPort => ({
  needsApproval: () => decision,
  latestDraftRev: () => draftRev,
  autoLock: async () => false,
  approvedCheckDescriptions: () => [],
  verify: async () => {
    throw new Error('verify is not part of drafting');
  },
  captureBaseline: async (_goal: Goal) => {},
});

async function drafted(r: GoalRunner, id: string) {
  const start = await r.draftChecks(id);
  return start.ok ? { ok: true as const, outcome: await start.outcome } : start;
}

describe('GoalRunner.draftChecks outcome', () => {
  let store: SQLiteGoalStore;
  let planCalls: string[];

  beforeEach(() => {
    draftRev = 0;
    proposes = true;
    store = new SQLiteGoalStore(':memory:');
    planCalls = [];
  });

  const make = (status: GoalStatus) => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 'Ship it',
      goalText: 'Do the thing',
    });
    store.saveAttempt({
      goalId: goal.id,
      n: 1,
      sessionKey: `goal:${goal.id}:attempt-1`,
      outputMd: null,
      artifacts: null,
      verdict: { score: 0.2, perCriterion: [] },
      strategyUsed: 'first',
      costUsd: null,
      traceId: null,
      startedAt: Date.now(),
      completedAt: Date.now(),
    });
    store.updateStatus(goal.id, status);
    return goal;
  };

  const runner = (verifier: GoalVerifierPort, extra: Partial<GoalRunnerConfig> = {}) =>
    new GoalRunner({
      store,
      hooks: new DefaultHookRegistry(),
      judgeCheck: passJudge,
      verifier,
      verifierMode: 'optional',
      runPlan: async function* (sessionKey): AsyncGenerator<AgentEvent> {
        planCalls.push(sessionKey);
        if (proposes) draftRev += 1;
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
      ...extra,
    });

  it('draftChecks answers on the claim, before the planning turn ends; the outcome settles later (I1)', async () => {
    const goal = make('interrupted');
    let finish = () => {};
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const r = runner(port({ outcome: 'park' }), {
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        await gate;
        draftRev += 1;
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
    });
    const start = await r.draftChecks(goal.id);
    expect(start.ok).toBe(true);
    expect(store.get(goal.id)?.status).not.toBe('awaiting_approval');
    expect(store.get(goal.id)?.status).not.toBe('interrupted');
    expect(Reflect.get(r, 'activeRuns').size).toBe(1);
    finish();
    if (!start.ok) throw new Error('unreachable');
    expect(await start.outcome).toBe('parked');
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
  });

  it('no proposal records checks_drafted { skipped: none_proposed } after the turn plan_start (U7, I1)', async () => {
    proposes = false;
    const goal = make('needs_clarification');
    const r = runner(port({ outcome: 'park' }));
    await drafted(r, goal.id);
    const events = store.getEvents(goal.id);
    const planStart = events.map((e) => e.eventType).lastIndexOf('plan_start');
    const none = events.findIndex(
      (e) => e.eventType === 'checks_drafted' && e.payload.skipped === 'none_proposed',
    );
    expect(planStart).toBeGreaterThanOrEqual(0);
    expect(none).toBeGreaterThan(planStart);
  });

  it('a restore the store refuses is outcome ended with the real status, not no_checks_proposed (M3)', async () => {
    proposes = false;
    const goal = make('interrupted');
    vi.spyOn(store, 'restoreAfterDrafting').mockReturnValue(false);
    const r = runner(port({ outcome: 'park' }));
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'ended' });
    expect(Reflect.get(r, 'activeRuns').size).toBe(0);
  });

  it('a park the store refuses is outcome ended, not parked (M2)', async () => {
    const goal = make('interrupted');
    vi.spyOn(store, 'parkGoal').mockReturnValue(false);
    const r = runner(port({ outcome: 'park' }));
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'ended' });
    expect(Reflect.get(r, 'activeRuns').size).toBe(0);
  });

  it('a planning turn that errors is outcome ended (M2)', async () => {
    const goal = make('interrupted');
    const r = runner(port({ outcome: 'park' }), {
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'error', error: 'boom', code: 'x' } as AgentEvent;
      },
    });
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'ended' });
    expect(store.get(goal.id)?.status).not.toBe('awaiting_approval');
    expect(Reflect.get(r, 'activeRuns').size).toBe(0);
  });

  it.each(['restoreAfterDrafting', 'parkGoal'] as const)(
    'a %s that throws still releases the run, and the outcome rejects (M4)',
    async (member) => {
      proposes = member === 'parkGoal';
      const goal = make('interrupted');
      vi.spyOn(store, member).mockImplementation(() => {
        throw new Error('SQLITE_BUSY');
      });
      const r = runner(port({ outcome: 'park' }));
      const start = await r.draftChecks(goal.id);
      if (!start.ok) throw new Error('unreachable');
      await expect(start.outcome).rejects.toThrow('SQLITE_BUSY');
      expect(Reflect.get(r, 'activeRuns').size).toBe(0);
      await r.whenIdle();
    },
  );

  it('a restore tells the workspace port a needs_clarification goal is parked again (M10)', async () => {
    proposes = false;
    const parked = vi.fn();
    const workspace = {
      prefetch: vi.fn(),
      parked,
      ended: vi.fn(),
      interrupted: vi.fn(),
    };
    const goal = make('needs_clarification');
    const r = runner(port({ outcome: 'park' }), { workspace });
    await drafted(r, goal.id);
    expect(parked).toHaveBeenCalledWith(goal.id, 'clarification');
  });

  it('draftChecks is unavailable on a store without restoreAfterDrafting, writing nothing (M5)', async () => {
    const goal = make('interrupted');
    const bare = Object.create(store, { restoreAfterDrafting: { value: undefined } });
    const r = runner(port({ outcome: 'park' }), { store: bare });
    expect(await drafted(r, goal.id)).toEqual({ ok: false, reason: 'unavailable' });
    expect(store.get(goal.id)?.status).toBe('interrupted');
    expect(store.get(goal.id)?.resumeCount).toBe(0);
    expect(planCalls).toHaveLength(0);
  });
});
