import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import type { GoalStatus } from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../canonical';
import { EvidenceStore } from '../evidence-store';
import { readReview } from '../review-decide';
import { GoalReviewService, ReviewServiceError } from '../review-service';

// A person's decision on a goal parked in `needs_review`. The runner is the one writer of goal status; here
// it is a stub that applies the same conditional store write the real GoalRunner.finishReview does.

class MemCas {
  readonly blobs = new Map<string, string>();
  async put(content: string) {
    const h = sha256Hex(content);
    this.blobs.set(h, content);
    return h;
  }
  async get(h: string) {
    return this.blobs.get(h) ?? null;
  }
  async has(h: string) {
    return this.blobs.has(h);
  }
  hash(content: string) {
    return sha256Hex(content);
  }
  async remove(h: string) {
    this.blobs.delete(h);
  }
}

describe('GoalReviewService.decideReview', () => {
  let store: ReviewGoalStore;
  let finish: ReturnType<typeof vi.fn>;
  let service: GoalReviewService;

  beforeEach(() => {
    store = new ReviewGoalStore(':memory:');
    finish = vi.fn((id: string, d: { kind: 'accept' | 'reject' | 'exhaust'; note: string }) => {
      const to = { accept: 'completed', reject: 'failed', exhaust: 'exhausted' } as const;
      const ok = store.leaveReview(id, to[d.kind], {
        ...(d.kind === 'accept' ? { verificationLevel: 'human' as const } : {}),
        ...(d.kind === 'reject' ? { errorText: d.note } : {}),
      });
      return ok ? to[d.kind] : null;
    });
    const evidence = new EvidenceStore({
      cas: new MemCas(),
      rows: store,
      allGoalIds: () => store.list().map((g) => g.id),
      terminalGoalIds: () => [],
    });
    service = new GoalReviewService({
      store,
      runner: {
        rejectAwaitingApproval: vi.fn(),
        finishReview: finish as never,
      },
      evidence,
      buildLock: vi.fn(),
      channelApprovers: () => new Set(),
      autoApprove: 'never',
    });
  });

  /** A goal parked in needs_review after `attempts` attempts. */
  function parked(attempts = 1, maxAttempts = 3) {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
      maxAttempts,
    });
    for (let n = 1; n <= attempts; n++) {
      store.saveAttempt({
        goalId: goal.id,
        n,
        sessionKey: `s${n}`,
        outputMd: `out ${n}`,
        artifacts: null,
        verdict: null,
        strategyUsed: 'first',
        costUsd: null,
        traceId: null,
        startedAt: 1,
        completedAt: 2,
      });
    }
    store.claimGoal(goal.id, 'run-1');
    store.updateRunStatus(goal.id, 'run-1', 'needs_review');
    store.appendEvent(goal.id, 'review_requested', {
      reason: 'judges disagree',
      attemptN: attempts,
    });
    return goal;
  }

  const decide = (
    goalId: string,
    kind: 'accept' | 'reject' | 'retry',
    note = '',
    via: 'web' | 'cli' = 'web',
  ) => service.decideReview({ goalId, kind, note, actor: 'me', via });
  const status = (id: string): GoalStatus | undefined => store.get(id)?.status;

  it('m-C: a decision leaves no review row when the review_decided event cannot be written', async () => {
    const goal = parked();
    const real = store.appendEvent.bind(store);
    vi.spyOn(store, 'appendEvent').mockImplementation((id, t, p) => {
      if (t === 'review_decided') throw new Error('disk full');
      real(id, t, p);
    });
    await expect(decide(goal.id, 'accept')).rejects.toThrow('disk full');
    expect(store.listReviews(goal.id)).toEqual([]);
  });

  it('accept stamps human and records human_decision evidence', async () => {
    const goal = parked();
    const out = await decide(goal.id, 'accept', 'verified by hand');
    // The decider reaches `finishReview`, which stamps the checked commit only for a person.
    expect(finish).toHaveBeenCalledWith(goal.id, {
      kind: 'accept',
      note: 'verified by hand',
      actor: 'me',
      via: 'web',
    });
    expect(out.status).toBe('completed');
    expect(store.get(goal.id)?.verificationLevel).toBe('human');
    const ev = store.listEvidence(goal.id).filter((e) => e.kind === 'human_decision');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ producer: 'human', attemptN: 1 });
    expect(store.listReviews(goal.id).map((r) => [r.kind, r.note, r.decidedBy, r.via])).toEqual([
      ['accept', 'verified by hand', 'me', 'web'],
    ]);
    const decided = store.getEvents(goal.id).filter((e) => e.eventType === 'review_decided');
    expect(decided).toHaveLength(1);
    expect(decided[0]?.payload).toMatchObject({ kind: 'accept', actor: 'me', via: 'web' });
  });

  it('reject fails the goal with the note as its error', async () => {
    const goal = parked();
    const out = await decide(goal.id, 'reject', 'wrong approach', 'cli');
    expect(out.status).toBe('failed');
    expect(out.errorText).toBe('wrong approach');
    expect(store.listReviews(goal.id)[0]).toMatchObject({ kind: 'reject', via: 'cli' });
    // E2 RD6: the event carries the decision kind too (the evidence page reads it).
    const decided = store.getEvents(goal.id).filter((e) => e.eventType === 'review_decided');
    expect(decided.at(-1)?.payload).toMatchObject({ kind: 'reject', via: 'cli' });
  });

  it('retry within the attempts left is recorded and starts nothing (P28: the host sweep starts it)', async () => {
    const goal = parked(1, 3);
    const out = await decide(goal.id, 'retry', 'cover the edge case');
    expect(out.status).toBe('needs_review');
    expect(finish).not.toHaveBeenCalled();
    const decided = store.getEvents(goal.id).filter((e) => e.eventType === 'review_decided');
    expect(decided.at(-1)?.payload).toMatchObject({ kind: 'retry', note: 'cover the edge case' });
    expect(store.listReviews(goal.id)[0]).toMatchObject({ kind: 'retry' });
  });

  it('retry beyond maxAttempts exhausts', async () => {
    const goal = parked(3, 3);
    const out = await decide(goal.id, 'retry', 'once more');
    expect(finish).toHaveBeenCalledWith(goal.id, {
      kind: 'exhaust',
      note: 'once more',
      actor: 'me',
      via: 'web',
    });
    expect(out.status).toBe('exhausted');
    expect(store.listReviews(goal.id)[0]).toMatchObject({ kind: 'retry' });
  });

  it('decide on a goal that is not in review is bad_state (409 on the web)', async () => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    await expect(decide(goal.id, 'accept')).rejects.toMatchObject({ code: 'bad_state' });
    expect(finish).not.toHaveBeenCalled();
    expect(store.listReviews(goal.id)).toEqual([]);
  });

  it('a second decision is refused and records nothing', async () => {
    const goal = parked();
    await decide(goal.id, 'accept');
    await expect(decide(goal.id, 'reject', 'late')).rejects.toBeInstanceOf(ReviewServiceError);
    expect(status(goal.id)).toBe('completed');
    expect(store.listReviews(goal.id)).toHaveLength(1);
  });

  it('a decision that loses the race to another process records nothing', async () => {
    const goal = parked();
    finish.mockReturnValueOnce(null);
    await expect(decide(goal.id, 'accept')).rejects.toMatchObject({ code: 'bad_state' });
    expect(store.listReviews(goal.id)).toEqual([]);
  });

  it('an unknown goal is not_found', async () => {
    await expect(decide('missing', 'accept')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a retry that raced an accept records nothing on the goal that ended', async () => {
    const goal = parked(1, 3);
    // the accept lands between the service's status read and its record
    const decided = store.recordRetry.bind(store);
    store.recordRetry = (...a) => {
      store.leaveReview(goal.id, 'completed', { verificationLevel: 'human' });
      return decided(...a);
    };
    await expect(decide(goal.id, 'retry', 'again')).rejects.toMatchObject({ code: 'bad_state' });
    expect(status(goal.id)).toBe('completed');
    expect(store.listReviews(goal.id)).toEqual([]);
    expect(store.getEvents(goal.id).filter((e) => e.eventType === 'review_decided')).toEqual([]);
  });

  it('a second retry of the same attempt records nothing', async () => {
    const goal = parked(1, 3);
    await decide(goal.id, 'retry', 'once');
    await expect(decide(goal.id, 'retry', 'twice')).rejects.toMatchObject({ code: 'bad_state' });
    expect(store.listReviews(goal.id)).toHaveLength(1);
    expect(store.getEvents(goal.id).filter((e) => e.eventType === 'review_decided')).toHaveLength(
      1,
    );
  });

  it('the retry event carries the attempt it was decided for', async () => {
    const goal = parked(2, 3);
    await decide(goal.id, 'retry', 'n');
    const decided = store.getEvents(goal.id).filter((e) => e.eventType === 'review_decided');
    expect(decided.at(-1)?.payload.attemptN).toBe(2);
  });

  it('the review view says a retry is queued, until the goal is parked again', async () => {
    const goal = parked(1, 3);
    expect(readReview(store, goal.id).pendingRetry).toBe(false);
    await decide(goal.id, 'retry', 'n');
    expect(readReview(store, goal.id).pendingRetry).toBe(true);
    store.appendEvent(goal.id, 'review_requested', { reason: 'again', attemptN: 2 });
    expect(readReview(store, goal.id).pendingRetry).toBe(false);
  });

  // E2 N5: the queued-retry flag is bound to the LATEST attempt (same rule as `pendingRetry` in goal-runner).
  it('a retry recorded for an older attempt is not shown as queued', () => {
    const goal = parked(2, 3);
    store.appendEvent(goal.id, 'review_decided', { kind: 'retry', note: 'n', attemptN: 1 });
    expect(readReview(store, goal.id).pendingRetry).toBe(false);
    store.appendEvent(goal.id, 'review_decided', { kind: 'retry', note: 'n', attemptN: 2 });
    expect(readReview(store, goal.id).pendingRetry).toBe(true);
  });

  it('a runner that cannot decide is unavailable, not "no longer in review"', async () => {
    const goal = parked();
    finish.mockReturnValueOnce('unsupported');
    await expect(decide(goal.id, 'accept')).rejects.toMatchObject({ code: 'unavailable' });
    expect(store.listReviews(goal.id)).toEqual([]);
  });
});

describe('GoalReviewService.markReviewStarted', () => {
  let store: ReviewGoalStore;
  let service: GoalReviewService;
  beforeEach(() => {
    store = new ReviewGoalStore(':memory:');
    service = new GoalReviewService({
      store,
      runner: {
        rejectAwaitingApproval: vi.fn(),
        finishReview: vi.fn(),
      },
      evidence: new EvidenceStore({
        cas: new MemCas(),
        rows: store,
        allGoalIds: () => [],
        terminalGoalIds: () => [],
      }),
      buildLock: vi.fn(),
      channelApprovers: () => new Set(),
      autoApprove: 'never',
    });
  });
  const inReview = () => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    store.claimGoal(goal.id, 'r');
    store.updateRunStatus(goal.id, 'r', 'needs_review');
    store.appendEvent(goal.id, 'review_requested', { reason: 'x', attemptN: 1 });
    return goal;
  };
  const started = (id: string) =>
    store.getEvents(id).filter((e) => e.eventType === 'review_started');

  it('records the first view of a review once', () => {
    const goal = inReview();
    service.markReviewStarted(goal.id, 'web');
    service.markReviewStarted(goal.id, 'web');
    expect(started(goal.id)).toHaveLength(1);
    expect(started(goal.id)[0]?.payload).toMatchObject({ actor: 'web' });
  });

  it('a later review of the same goal is a new review', () => {
    const goal = inReview();
    service.markReviewStarted(goal.id, 'web');
    store.appendEvent(goal.id, 'review_requested', { reason: 'again', attemptN: 2 });
    service.markReviewStarted(goal.id, 'web');
    expect(started(goal.id)).toHaveLength(2);
  });

  it('is a no-op for a goal that is not in review, or does not exist', () => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    service.markReviewStarted(goal.id, 'web');
    service.markReviewStarted('missing', 'web');
    expect(started(goal.id)).toEqual([]);
  });
});

describe('readReview', () => {
  it('reads why the goal is parked, the attempt under review, its verdict and evidence', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    for (const n of [1, 2]) {
      store.saveAttempt({
        goalId: goal.id,
        n,
        sessionKey: `s${n}`,
        outputMd: `out ${n}`,
        artifacts: null,
        verdict: n === 2 ? { score: 0.4, perCriterion: [] } : null,
        strategyUsed: 'first',
        costUsd: null,
        traceId: null,
        startedAt: 1,
        completedAt: 2,
      });
    }
    store.claimGoal(goal.id, 'r');
    store.updateRunStatus(goal.id, 'r', 'needs_review');
    store.appendEvent(goal.id, 'review_requested', { reason: 'old', attemptN: 1 });
    store.appendEvent(goal.id, 'review_requested', { reason: 'judges disagree', attemptN: 2 });
    store.appendEvidence({
      goalId: goal.id,
      attemptN: 2,
      criterionId: null,
      kind: 'junit',
      producer: 'runner',
      contentSha256: 'a'.repeat(64),
      bytes: 1,
      mime: 'text/xml',
      redacted: false,
      truncated: false,
    });
    store.appendEvidence({
      goalId: goal.id,
      attemptN: 1,
      criterionId: null,
      kind: 'diff',
      producer: 'runner',
      contentSha256: 'b'.repeat(64),
      bytes: 1,
      mime: 'text/x-diff',
      redacted: false,
      truncated: false,
    });
    const view = readReview(store, goal.id);
    expect(view).toMatchObject({ reason: 'judges disagree', attemptN: 2, verdict: { score: 0.4 } });
    expect(view.evidence.map((e) => e.kind)).toEqual(['junit']);
  });

  it('refuses a goal that is not in review or does not exist', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    expect(() => readReview(store, goal.id)).toThrow(
      expect.objectContaining({ code: 'bad_state' }),
    );
    expect(() => readReview(store, 'missing')).toThrow(
      expect.objectContaining({ code: 'not_found' }),
    );
  });
});
