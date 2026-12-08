import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, Goal, GoalAwaitingHumanPayload, GoalStatus } from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextAttemptN } from '../draft-checks';
import { GoalRunner, type GoalRunnerConfig } from '../index';
import type { GoalApprovalDecision, GoalVerifierPort } from '../verifier-port';
import { passJudge } from './helpers/judges';

// `GoalRunner.draftChecks` (task GAPS-2, D13): the operator's opt-in upgrade of an interrupted or clarification-parked
// goal. It runs the planning turn with drafting and parks the goal for a person; it never locks, never retro-locks,
// and approval continues the goal at the attempt it left off at (Q7).

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** `draftChecks` answers on the claim; this awaits the turn's outcome too (what the CLI does). */
async function drafted(r: GoalRunner, id: string) {
  const start = await r.draftChecks(id);
  return start.ok ? { ok: true as const, outcome: await start.outcome } : start;
}

/** The draft rev the fake verifier reports; the planning turn below raises it when it "proposes" checks (U7). */
let draftRev = 0;

function port(
  decision: GoalApprovalDecision,
  extra: Partial<GoalVerifierPort> = {},
): GoalVerifierPort & { captureBaseline: ReturnType<typeof vi.fn> } {
  const captureBaseline = vi.fn(async (_goal: Goal) => {});
  return {
    needsApproval: () => decision,
    latestDraftRev: () => draftRev,
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    verify: async () => {
      throw new Error('verify is not part of drafting');
    },
    ...extra,
    captureBaseline,
  };
}

describe('GoalRunner.draftChecks', () => {
  let store: SQLiteGoalStore;
  let hooks: DefaultHookRegistry;
  let attempts: Array<{ sessionKey: string; firstMessage: string }>;
  let planCalls: string[];

  let proposes: boolean;

  beforeEach(() => {
    draftRev = 0;
    proposes = true;
    store = new SQLiteGoalStore(':memory:');
    hooks = new DefaultHookRegistry();
    attempts = [];
    planCalls = [];
  });

  /** A goal that already ran `judged` judged attempts (and one unfinished when `open`), then ended as `status`. */
  const make = (
    status: GoalStatus,
    o: { judged?: number; open?: boolean; maxAttempts?: number } = {},
  ) => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 'Ship it',
      goalText: 'Do the thing',
      ...(o.maxAttempts !== undefined ? { maxAttempts: o.maxAttempts } : {}),
    });
    const total = (o.judged ?? 0) + (o.open ? 1 : 0);
    for (let n = 1; n <= total; n++) {
      const open = o.open === true && n === total;
      store.saveAttempt({
        goalId: goal.id,
        n,
        sessionKey: `goal:${goal.id}:attempt-${n}`,
        outputMd: null,
        artifacts: null,
        verdict: open ? null : { score: 0.2, perCriterion: [] },
        strategyUsed: 'first',
        costUsd: null,
        traceId: null,
        startedAt: Date.now(),
        completedAt: open ? null : Date.now(),
      });
    }
    store.updateStatus(goal.id, status);
    return goal;
  };

  function runner(verifier: GoalVerifierPort | undefined, extra: Partial<GoalRunnerConfig> = {}) {
    return new GoalRunner({
      store,
      hooks,
      judgeCheck: passJudge,
      ...(verifier ? { verifier, verifierMode: 'optional' as const } : {}),
      runPlan: async function* (sessionKey): AsyncGenerator<AgentEvent> {
        planCalls.push(sessionKey);
        if (proposes) draftRev += 1;
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
      runAttempt: async function* (sessionKey, firstMessage): AsyncGenerator<AgentEvent> {
        attempts.push({ sessionKey, firstMessage });
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
      ...extra,
    });
  }

  it('draftChecks plans an interrupted goal and parks it awaiting_approval without running an attempt', async () => {
    const fired: GoalAwaitingHumanPayload[] = [];
    hooks.registerVoid('goal_awaiting_human', async (p) => {
      fired.push(p);
    });
    const goal = make('interrupted', { judged: 1 });
    const parkGoal = vi.spyOn(store, 'parkGoal');
    const r = runner(port({ outcome: 'park', tier: 'T1' }));

    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'parked' });
    await r.whenIdle();

    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
    expect(store.getEvents(goal.id).map((e) => e.eventType)).toContain('plan_start');
    expect(planCalls).toEqual([`goal:${goal.id}:plan`]);
    expect(attempts).toHaveLength(0);
    expect(store.getAttempts(goal.id)).toHaveLength(1);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ goalId: goal.id, kind: 'approve_checks', tier: 'T1' });
    expect(fired[0]?.reason).toMatch(/1 attempt.*workspace was already modified/);
    expect(parkGoal).toHaveBeenCalledTimes(1);
    // The lease is released: the stale sweep leaves a parked goal alone.
    expect(store.interruptStale(0)).toEqual([]);
    expect(store.get(goal.id)?.resumeCount).toBe(1);
  });

  it.each(['interrupted', 'needs_clarification'] as const)(
    'draftChecks with no new proposal restores a %s goal instead of parking it (U7)',
    async (prior) => {
      const fired: GoalAwaitingHumanPayload[] = [];
      hooks.registerVoid('goal_awaiting_human', async (p) => {
        fired.push(p);
      });
      proposes = false;
      const goal = make(prior, { judged: 1 });
      const parkGoal = vi.spyOn(store, 'parkGoal');
      const restore = vi.spyOn(store, 'restoreAfterDrafting');
      const r = runner(port({ outcome: 'park' }));

      expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'no_checks_proposed' });
      await r.whenIdle();

      expect(store.get(goal.id)?.status).toBe(prior);
      expect(parkGoal).not.toHaveBeenCalled();
      expect(restore).toHaveBeenCalledTimes(1);
      expect(fired).toHaveLength(0);
      expect(attempts).toHaveLength(0);
      expect(planCalls).toHaveLength(1);
      // The lease is dropped with the status, in the same write: nothing left for the stale sweep to interrupt.
      expect(store.interruptStale(0)).toEqual([]);
      expect(Reflect.get(r, 'activeRuns').size).toBe(0);
    },
  );

  it('draftChecks with an older draft already present and no new proposal still restores the goal (U7)', async () => {
    draftRev = 3;
    proposes = false;
    const goal = make('interrupted', { judged: 1 });
    const r = runner(port({ outcome: 'park' }));
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'no_checks_proposed' });
    expect(store.get(goal.id)?.status).toBe('interrupted');
  });

  it('draftChecks with a newer rev parks even when an older draft existed', async () => {
    draftRev = 3;
    const goal = make('interrupted', { judged: 1 });
    const r = runner(port({ outcome: 'park' }));
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'parked' });
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
  });

  it('a goal cancelled during the planning turn is not restored over its cancel (U7)', async () => {
    proposes = false;
    const goal = make('interrupted', { judged: 1 });
    const r = runner(port({ outcome: 'park' }), {
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        r.cancel(goal.id);
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
    });
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'ended' });
    expect(store.get(goal.id)?.status).toBe('cancelled');
  });

  it('draftChecks parks a needs_clarification goal', async () => {
    const goal = make('needs_clarification', { judged: 1 });
    const r = runner(port({ outcome: 'park' }));
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'parked' });
    await r.whenIdle();
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
    expect(attempts).toHaveLength(0);
  });

  it('draftChecks never auto-locks: a strong T0 draft under autoApprove t0 still parks', async () => {
    const autoLock = vi.fn(async () => true);
    const goal = make('interrupted', { judged: 1 });
    const r = runner(port({ outcome: 'auto_approve', via: 'auto_t0' }, { autoLock }));
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'parked' });
    await r.whenIdle();
    expect(autoLock).not.toHaveBeenCalled();
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
    expect(store.getLock(goal.id)).toBeNull();
  });

  it('draftChecks overrides a small-goal skip but refuses verifier_off', async () => {
    const small = make('interrupted', { judged: 1 });
    const r = runner(port({ outcome: 'skip', reason: 'small' }));
    expect(await drafted(r, small.id)).toEqual({ ok: true, outcome: 'parked' });
    await r.whenIdle();
    expect(store.get(small.id)?.status).toBe('awaiting_approval');

    planCalls.length = 0;
    const off = make('interrupted', { judged: 1 });
    const before = store.getEvents(off.id).length;
    const r2 = runner(port({ outcome: 'skip' }));
    expect(await drafted(r2, off.id)).toEqual({ ok: false, reason: 'verifier_off' });
    expect(store.get(off.id)?.status).toBe('interrupted');
    expect(store.get(off.id)?.resumeCount).toBe(0);
    expect(store.getEvents(off.id)).toHaveLength(before);
    expect(planCalls).toHaveLength(0);
  });

  it('draftChecks refuses a locked goal, a running goal and a missing goal, writing nothing', async () => {
    const r = runner(port({ outcome: 'park' }));

    const locked = make('interrupted', { judged: 1 });
    vi.spyOn(store, 'getLock').mockReturnValue({ goalId: locked.id } as never);
    expect(await drafted(r, locked.id)).toEqual({ ok: false, reason: 'locked' });
    vi.restoreAllMocks();

    const running = make('running', { judged: 1 });
    expect(await drafted(r, running.id)).toEqual({ ok: false, reason: 'wrong_status' });
    expect(await drafted(r, 'missing')).toEqual({ ok: false, reason: 'not_found' });

    for (const g of [locked, running]) {
      expect(store.get(g.id)?.resumeCount).toBe(0);
      expect(store.getEvents(g.id).map((e) => e.eventType)).not.toContain('plan_start');
    }
    expect(store.get(locked.id)?.status).toBe('interrupted');
    expect(planCalls).toHaveLength(0);
  });

  it('draftChecks drafts for a goal parked in awaiting_approval with no draft, and refuses one that has a draft', async () => {
    const r = runner(port({ outcome: 'park', tier: 'T1' }));
    const bare = make('awaiting_approval', { judged: 0 });
    expect(await drafted(r, bare.id)).toEqual({ ok: true, outcome: 'parked' });
    expect(store.get(bare.id)?.status).toBe('awaiting_approval');
    expect(planCalls).toEqual([`goal:${bare.id}:plan`]);

    draftRev = 3; // a draft exists: the person approves it, drafting again would replace it
    const drafted3 = make('awaiting_approval', { judged: 0 });
    expect(await drafted(r, drafted3.id)).toEqual({ ok: false, reason: 'wrong_status' });
    expect(store.get(drafted3.id)?.status).toBe('awaiting_approval');
  });

  it('a parked no-draft goal whose planning turn proposes nothing is restored to awaiting_approval', async () => {
    proposes = false;
    const r = runner(port({ outcome: 'park', tier: 'T1' }));
    const bare = make('awaiting_approval', { judged: 0 });
    expect(await drafted(r, bare.id)).toEqual({ ok: true, outcome: 'no_checks_proposed' });
    expect(store.get(bare.id)?.status).toBe('awaiting_approval');
  });

  it('draftChecks refuses when no attempt is left', async () => {
    const goal = make('interrupted', { judged: 2, maxAttempts: 2 });
    const r = runner(port({ outcome: 'park' }));
    expect(await drafted(r, goal.id)).toEqual({ ok: false, reason: 'no_attempts_left' });
    expect(store.get(goal.id)?.status).toBe('interrupted');
    expect(planCalls).toHaveLength(0);
  });

  it('draftChecks allows the last attempt: the next attempt equal to maxAttempts is not refused', async () => {
    const goal = make('interrupted', { judged: 1, maxAttempts: 2 });
    const r = runner(port({ outcome: 'park' }));
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'parked' });
    await r.whenIdle();
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
  });

  it('draftChecks ignores a lost claim: wrong_status, no plan_start, no active run', async () => {
    const goal = make('interrupted', { judged: 1 });
    vi.spyOn(store, 'resumeForDrafting').mockReturnValue(false);
    const r = runner(port({ outcome: 'park' }));
    expect(await drafted(r, goal.id)).toEqual({ ok: false, reason: 'wrong_status' });
    await r.whenIdle();
    expect(store.getEvents(goal.id).map((e) => e.eventType)).not.toContain('plan_start');
    expect(planCalls).toHaveLength(0);
    expect(Reflect.get(r, 'activeRuns').size).toBe(0);
    expect(store.get(goal.id)?.status).toBe('interrupted');
  });

  it('draftChecks is unavailable without a planning turn, a verifier or a shutdown-free runner', async () => {
    const goal = make('interrupted', { judged: 1 });
    expect(await drafted(runner(undefined), goal.id)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    const noPlan = runner(port({ outcome: 'park' }), { runPlan: undefined });
    expect(await drafted(noPlan, goal.id)).toEqual({ ok: false, reason: 'unavailable' });
    const r = runner(port({ outcome: 'park' }));
    await r.shutdown();
    expect(await drafted(r, goal.id)).toEqual({ ok: false, reason: 'unavailable' });
    expect(store.get(goal.id)?.status).toBe('interrupted');
  });
});

describe('nextAttemptN', () => {
  const at = (n: number, judged: boolean) => ({
    n,
    verdict: judged ? { score: 1, perCriterion: [] } : null,
  });
  it('nextAttemptN: no attempts -> 1; an unfinished latest -> its n; a judged latest -> n+1', () => {
    expect(nextAttemptN([])).toBe(1);
    expect(nextAttemptN([at(1, true), at(2, false)])).toBe(2);
    expect(nextAttemptN([at(1, true), at(2, true)])).toBe(3);
  });
});

describe('approval after an upgrade', () => {
  let store: SQLiteGoalStore;
  let attempts: Array<{ sessionKey: string; firstMessage: string }>;

  beforeEach(() => {
    draftRev = 0;
    store = new SQLiteGoalStore(':memory:');
    attempts = [];
  });

  const runner = (verifier: GoalVerifierPort) =>
    new GoalRunner({
      store,
      judgeCheck: passJudge,
      verifier,
      verifierMode: 'optional',
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        draftRev += 1;
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
      runAttempt: async function* (sessionKey, firstMessage): AsyncGenerator<AgentEvent> {
        attempts.push({ sessionKey, firstMessage });
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });

  const seed = (open: boolean) => {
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
      verdict: open ? null : { score: 0.2, perCriterion: [] },
      strategyUsed: 'first',
      costUsd: null,
      traceId: null,
      startedAt: Date.now(),
      completedAt: open ? null : Date.now(),
    });
    store.updateStatus(goal.id, 'interrupted');
    return goal;
  };

  it('approval after an upgrade continues at the next attempt, not attempt 1', async () => {
    const goal = seed(false);
    const r = runner(port({ outcome: 'park' }));
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'parked' });
    await r.whenIdle();
    expect(await r.resumeAfterApproval(goal.id)).toBe(true);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    await r.whenIdle();

    expect(attempts.map((a) => a.sessionKey)).toEqual([`goal:${goal.id}:attempt-2`]);
    expect(attempts[0]?.firstMessage).toContain(
      'Checks were approved after earlier attempts; continue the goal.',
    );
    expect(store.getAttempts(goal.id).map((a) => a.n)).toEqual([1, 2]);
  });

  it('approval after an upgrade re-enters an interrupted attempt without a duplicate row', async () => {
    const goal = seed(true);
    const r = runner(port({ outcome: 'park' }));
    expect(await drafted(r, goal.id)).toEqual({ ok: true, outcome: 'parked' });
    await r.whenIdle();
    expect(await r.resumeAfterApproval(goal.id)).toBe(true);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    await r.whenIdle();

    expect(attempts.map((a) => a.sessionKey)).toEqual([`goal:${goal.id}:attempt-1`]);
    expect(store.getAttempts(goal.id).map((a) => a.n)).toEqual([1]);
    // The workspace was already modified by the unfinished attempt 1, so the continue line leads it too.
    expect(attempts[0]?.firstMessage).toContain(
      'Checks were approved after earlier attempts; continue the goal.',
    );
  });

  it('a fresh approved goal still starts at attempt 1', async () => {
    const p = port({ outcome: 'park' });
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    const r = runner(p);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
    await r.whenIdle();
    expect(await r.resumeAfterApproval(goal.id)).toBe(true);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    await r.whenIdle();

    expect(attempts.map((a) => a.sessionKey)).toEqual([`goal:${goal.id}:attempt-1`]);
    expect(attempts[0]?.firstMessage).not.toContain('continue the goal');
  });
});
