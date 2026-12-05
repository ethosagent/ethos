import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, Goal } from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner } from '../index';
import type { GoalVerifierPort } from '../verifier-port';
import { passJudge } from './helpers/judges';

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const PAYLOAD = {
  v: 1,
  goalId: '',
  goalTextSha256: 'a',
  spec: { checks: [], rubric: [], threshold: 0.8 },
  lockedFiles: [],
  baseline: { gitHead: null, manifestSha256: 'b' },
  sandbox: { image: 'img@sha256:x', imagesByDriver: {} },
  judge: { panel: [] },
} as never;

// P28: approval surfaces only record the decision; a host's sweep (`resumeApproved`) is the one that
// starts the run, and only for goals it owns.
describe('GoalRunner.resumeApproved', () => {
  let store: SQLiteGoalStore;
  let attempts: string[];

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    attempts = [];
  });

  const verifier: GoalVerifierPort = {
    needsApproval: () => ({ outcome: 'park' }),
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    latestDraftRev: () => 0,
    captureBaseline: async () => {},
    verify: async () => ({
      score: 1,
      perCriterion: [{ id: 'c1', pass: true, evidence: 'ok', method: 'sandbox', status: 'pass' }],
      lockSha256: 's',
      flags: [],
      decision: 'converged',
      verification: 'verified',
      level: 'verified',
    }),
  };

  const runner = () =>
    new GoalRunner({
      store,
      hooks: new DefaultHookRegistry(),
      judgeCheck: passJudge,
      verifier,
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
      runAttempt: async function* (sessionKey): AsyncGenerator<AgentEvent> {
        attempts.push(sessionKey);
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });

  const parked = async (r: GoalRunner, personalityId = 'p'): Promise<Goal> => {
    const goal = store.create({
      userId: 'u',
      personalityId,
      origin: 'cli',
      title: 't',
      goalText: 'x',
    });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
    await r.whenIdle();
    return goal;
  };

  // What `GoalReviewService.rejectDraft` records for "run unverified": the review row and its event.
  const rejectUnverified = (goal: Goal, note = 'no thanks') => {
    store.recordReview(goal.id, null, { kind: 'reject_checks', note, decidedBy: 'me', via: 'cli' });
    store.appendEvent(goal.id, 'review_decided', {
      kind: 'reject_checks',
      via: 'cli',
      actor: 'me',
      runUnverified: true,
    });
  };

  const lock = (goal: Goal) =>
    store.lockChecks({
      goalId: goal.id,
      payload: { ...(PAYLOAD as object), goalId: goal.id } as never,
      payloadSha256: 's',
      approvedBy: 'me',
      approvedVia: 'cli',
      tier: 'T0',
    });

  it('starts nothing for a goal nobody decided', async () => {
    const r = runner();
    const goal = await parked(r);
    expect(await r.resumeApproved()).toEqual([]);
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
    expect(attempts).toEqual([]);
  });

  it('resumes a goal whose checks were locked, once', async () => {
    const r = runner();
    const goal = await parked(r);
    lock(goal);
    // Recording the decision starts no run: the status stays parked until a host sweeps.
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
    expect(await r.resumeApproved()).toEqual([goal.id]);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(await r.resumeApproved()).toEqual([]);
    expect(attempts).toHaveLength(1);
  });

  it('resumes a goal whose drafted checks were rejected with "run unverified"', async () => {
    const r = runner();
    const goal = await parked(r);
    rejectUnverified(goal);
    expect(await r.resumeApproved()).toEqual([goal.id]);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(store.get(goal.id)?.verificationLevel).toBe('unverified');
  });

  // D4 N3 + M1: the decision answers ONE park, ordered by event seq (the one monotonic order), not by wall
  // clock across tables. A "run unverified" recorded for an earlier park must not resume the goal after it
  // parked again, even when both happen in the SAME millisecond or the clock stepped backwards.
  it.each([
    ['later', 1_002_000],
    ['the same millisecond', 1_001_000],
    ['an earlier clock (stepped back)', 900_000],
  ])(
    'does not resume a re-parked goal on a "run unverified" recorded for an earlier park (park %s)',
    async (_n, parkAt) => {
      vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
      try {
        const r = runner();
        const goal = await parked(r);
        vi.setSystemTime(1_001_000);
        rejectUnverified(goal);
        // The run was interrupted before attempt 1 and the goal parked again.
        vi.setSystemTime(parkAt);
        store.appendEvent(goal.id, 'checks_drafted', { awaiting: true });
        expect(await r.resumeApproved()).toEqual([]);
        expect(store.get(goal.id)?.status).toBe('awaiting_approval');
        vi.setSystemTime(1_003_000);
        rejectUnverified(goal, 'still no');
        expect(await r.resumeApproved()).toEqual([goal.id]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // m3 (B5): only a "run unverified" decision resumes; a cancel (`runUnverified: false`) is not consent.
  it('does not resume on a reject_checks event that is not "run unverified"', async () => {
    const r = runner();
    const goal = await parked(r);
    store.appendEvent(goal.id, 'review_decided', { kind: 'reject_checks', runUnverified: false });
    expect(await r.resumeApproved()).toEqual([]);
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
  });

  // m3: the park event is written with the status, so a crash cannot leave a parked goal whose latest park
  // event is an EARLIER park (a stale "run unverified" would then resume it).
  it('the runner parks with the park event in the same store write', async () => {
    const parkGoal = vi.spyOn(store, 'parkGoal');
    await parked(runner());
    expect(parkGoal).toHaveBeenCalledWith(expect.any(String), expect.any(String), {
      awaiting: true,
    });
  });

  it('resumes on a decision recorded in the same millisecond AFTER the park', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    try {
      const r = runner();
      const goal = await parked(r);
      store.appendEvent(goal.id, 'checks_drafted', { awaiting: true });
      rejectUnverified(goal);
      expect(await r.resumeApproved()).toEqual([goal.id]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('only resumes the goals this host owns', async () => {
    const r = runner();
    const mine = await parked(r, 'main');
    const theirs = await parked(r, 'team');
    lock(mine);
    lock(theirs);
    expect(await r.resumeApproved((g) => g.personalityId === 'main')).toEqual([mine.id]);
    await r.whenIdle();
    expect(store.get(theirs.id)?.status).toBe('awaiting_approval');
  });
});
