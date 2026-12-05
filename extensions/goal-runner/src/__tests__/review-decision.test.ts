// A person's decision on a needs_review goal, executed by the GoalRunner (the one writer of goal status):
// accept / reject / exhaust are conditional transitions; a recorded retry is started by the host sweep
// (`resumeApproved`, P28). The verifier is a fake port.
import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import type { AgentEvent, Goal, LockPayload } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { GoalRunner, type GoalRunnerConfig } from '../index';
import type { GoalVerifierPort, GoalVerifyResult } from '../verifier-port';

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const PAYLOAD = {
  v: 1,
  goalId: 'x',
  goalTextSha256: 'h',
  spec: { version: 1, checks: [], rubric: [], threshold: 0.8 },
  lockedFiles: [],
  baseline: { gitHead: null, manifestSha256: 'm' },
  sandbox: { image: 'img', imagesByDriver: {} },
  judge: { panel: [] },
  tier: 'T0',
} as LockPayload;

const review: GoalVerifyResult = {
  score: 0,
  perCriterion: [],
  lockSha256: 's',
  flags: [],
  decision: 'review',
  reviewReason: 'judges disagree',
};
const converged: GoalVerifyResult = {
  score: 1,
  perCriterion: [],
  lockSha256: 's',
  flags: [],
  decision: 'converged',
  verification: 'verified',
  level: 'verified',
};

describe('GoalRunner review decisions', () => {
  let store: ReviewGoalStore;
  let hooks: DefaultHookRegistry;
  let messages: string[];
  let verdicts: GoalVerifyResult[];

  const port: GoalVerifierPort = {
    needsApproval: () => ({ outcome: 'skip' }),
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    latestDraftRev: () => 0,
    captureBaseline: async () => {},
    verify: async () => verdicts.shift() ?? converged,
  };
  const runner = (extra: Partial<GoalRunnerConfig> = {}) =>
    new GoalRunner({
      ...extra,
      store,
      hooks,
      verifier: port,
      verifierMode: 'optional',
      runAttempt: async function* (_key, firstMessage): AsyncGenerator<AgentEvent> {
        messages.push(firstMessage);
        yield { type: 'done', text: `out ${messages.length}`, turnCount: 1 };
      },
    });

  /** A locked goal run once into needs_review. */
  const inReview = async (r: GoalRunner, maxAttempts = 3): Promise<Goal> => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 'Ship it',
      goalText: 'Do the thing',
      maxAttempts,
    });
    store.lockChecks({
      goalId: goal.id,
      payload: { ...PAYLOAD, goalId: goal.id },
      payloadSha256: 's',
      approvedBy: 'me',
      approvedVia: 'cli',
      tier: 'T0',
    });
    verdicts.push(review);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'needs_review', 'needs_review');
    return goal;
  };

  beforeEach(() => {
    store = new ReviewGoalStore(':memory:');
    hooks = new DefaultHookRegistry();
    messages = [];
    verdicts = [];
  });

  it('accept completes the goal as human-verified with the attempt output, and fires goal_completed', async () => {
    const done: string[] = [];
    hooks.registerVoid('goal_completed', async (p) => {
      done.push(p.goalId);
    });
    const r = runner();
    const goal = await inReview(r);
    expect(r.finishReview(goal.id, { kind: 'accept', note: 'looks right' })).toBe('completed');
    const g = store.get(goal.id);
    expect(g).toMatchObject({ status: 'completed', verificationLevel: 'human', outputMd: 'out 1' });
    expect(store.getEvents(goal.id).map((e) => e.eventType)).toContain('done');
    await waitFor(() => done.length === 1, 'goal_completed');
  });

  it('reject fails the goal with the note as errorText, and fires goal_failed', async () => {
    const failed: string[] = [];
    hooks.registerVoid('goal_failed', async (p) => {
      failed.push(p.errorText ?? '');
    });
    const r = runner();
    const goal = await inReview(r);
    expect(r.finishReview(goal.id, { kind: 'reject', note: 'wrong approach' })).toBe('failed');
    expect(store.get(goal.id)).toMatchObject({ status: 'failed', errorText: 'wrong approach' });
    await waitFor(() => failed.length === 1, 'goal_failed');
    expect(failed).toEqual(['wrong approach']);
  });

  it('exhaust ends the goal exhausted, never verified', async () => {
    const r = runner();
    const goal = await inReview(r);
    expect(r.finishReview(goal.id, { kind: 'exhaust', note: '' })).toBe('exhausted');
    expect(store.get(goal.id)).toMatchObject({
      status: 'exhausted',
      verificationLevel: 'unverified',
    });
  });

  it('a decision on a goal that is not in review changes nothing', async () => {
    const r = runner();
    const goal = await inReview(r);
    expect(r.finishReview(goal.id, { kind: 'accept', note: '' })).toBe('completed');
    expect(r.finishReview(goal.id, { kind: 'reject', note: 'late' })).toBeNull();
    expect(store.get(goal.id)?.status).toBe('completed');
    expect(r.finishReview('missing', { kind: 'accept', note: '' })).toBeNull();
  });

  it('the sweep starts a recorded retry: the note leads attempt 2, which can then converge', async () => {
    const r = runner();
    const goal = await inReview(r);
    store.appendEvent(goal.id, 'review_decided', {
      kind: 'retry',
      note: 'cover the edge case',
      attemptN: 1,
    });
    expect(await r.resumeApproved()).toEqual([goal.id]);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain('cover the edge case');
    expect(store.getAttempts(goal.id).map((a) => a.n)).toEqual([1, 2]);
    // it is not started again
    expect(await r.resumeApproved()).toEqual([]);
  });

  it('the sweep honours the owner filter, and ignores a retry the goal has since been re-parked after', async () => {
    const r = runner();
    const goal = await inReview(r);
    store.appendEvent(goal.id, 'review_decided', { kind: 'retry', note: 'n', attemptN: 1 });
    expect(await r.resumeApproved(() => false)).toEqual([]);
    expect(store.get(goal.id)?.status).toBe('needs_review');
    // a later review_requested supersedes the old decision
    store.appendEvent(goal.id, 'review_requested', { reason: 'again', attemptN: 2 });
    expect(await r.resumeApproved()).toEqual([]);
    expect(messages).toHaveLength(1);
  });

  it('a recorded accept is not a retry', async () => {
    const r = runner();
    const goal = await inReview(r);
    // attemptN is the retry's own binding (RDN9): without it the accept would pass for the wrong reason.
    store.appendEvent(goal.id, 'review_decided', { kind: 'accept', note: '', attemptN: 1 });
    expect(await r.resumeApproved()).toEqual([]);
  });

  // E2 N5: a retry recorded for an earlier attempt is not this review's retry.
  it('a retry recorded for another attempt is not started', async () => {
    const r = runner();
    const goal = await inReview(r);
    store.appendEvent(goal.id, 'review_decided', { kind: 'retry', note: 'n', attemptN: 7 });
    expect(await r.resumeApproved()).toEqual([]);
    expect(messages).toHaveLength(1);
  });

  it('accept and reject end the goal in its workspace (the sandbox is released)', async () => {
    const ended: Array<[string, string]> = [];
    const workspace = {
      prefetch: () => {},
      parked: () => {},
      interrupted: () => {},
      ended: (id: string, status: string) => {
        ended.push([id, status]);
      },
    };
    const r = runner({ workspace });
    const a = await inReview(r);
    const b = await inReview(r);
    r.finishReview(a.id, { kind: 'accept', note: '' });
    r.finishReview(b.id, { kind: 'reject', note: 'no' });
    expect(ended).toEqual(
      expect.arrayContaining([
        [a.id, 'completed'],
        [b.id, 'failed'],
      ]),
    );
  });

  it('two hosts sweeping one recorded retry start it once, even when one lists it before the other starts it', async () => {
    const one = runner();
    const goal = await inReview(one);
    store.appendEvent(goal.id, 'review_decided', { kind: 'retry', note: 'n', attemptN: 1 });
    const two = runner();
    // `two` has already listed the goal as in review when `one` claims it (owns() runs after the listing).
    let first: Promise<string[]> | null = null;
    const secondStarted = await two.resumeApproved(() => {
      first = one.resumeApproved();
      return true;
    });
    expect(secondStarted).toEqual([]);
    expect(await first).toEqual([goal.id]);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(messages).toHaveLength(2);
  });

  it('a retry recorded for an earlier attempt is not started', async () => {
    const r = runner();
    const goal = await inReview(r);
    store.appendEvent(goal.id, 'review_decided', { kind: 'retry', note: 'old', attemptN: 0 });
    expect(await r.resumeApproved()).toEqual([]);
    expect(messages).toHaveLength(1);
  });

  it('a retry recorded when no attempt is left ends the goal exhausted', async () => {
    const r = runner();
    const goal = await inReview(r, 1);
    store.appendEvent(goal.id, 'review_decided', { kind: 'retry', note: 'n', attemptN: 1 });
    expect(await r.resumeApproved()).toEqual([goal.id]);
    expect(store.get(goal.id)).toMatchObject({
      status: 'exhausted',
      verificationLevel: 'unverified',
    });
    expect(messages).toHaveLength(1);
  });

  it('a store without the review transitions answers unsupported, not null', async () => {
    const plain = new SQLiteGoalStore(':memory:');
    const goal = plain.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    plain.claimGoal(goal.id, 'run-1');
    plain.updateRunStatus(goal.id, 'run-1', 'needs_review');
    const r = new GoalRunner({
      store: plain,
      hooks,
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {},
    });
    expect(r.finishReview(goal.id, { kind: 'accept', note: '' })).toBe('unsupported');
    expect(plain.get(goal.id)?.status).toBe('needs_review');
  });
});
