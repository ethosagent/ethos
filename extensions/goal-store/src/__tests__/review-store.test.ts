import { describe, expect, it, vi } from 'vitest';
import { ReviewGoalStore } from '../review-store';

// The two status writes a person's decision on a `needs_review` goal makes. Each is ONE conditional UPDATE
// on `status = 'needs_review'`, so of two concurrent decisions exactly one applies.

function parked(store: ReviewGoalStore) {
  const goal = store.create({
    userId: 'u',
    personalityId: 'p',
    origin: 'cli',
    title: 't',
    goalText: 'g',
  });
  store.claimGoal(goal.id, 'run-1');
  store.updateRunStatus(goal.id, 'run-1', 'needs_review');
  return goal;
}

describe('ReviewGoalStore.leaveReview', () => {
  it('moves a needs_review goal to the terminal status once, dropping the lease', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    expect(
      store.leaveReview(goal.id, 'completed', { outputMd: 'out', verificationLevel: 'human' }),
    ).toBe(true);
    const done = store.get(goal.id);
    expect(done?.status).toBe('completed');
    expect(done?.verificationLevel).toBe('human');
    expect(done?.outputMd).toBe('out');
    expect(done?.completedAt).not.toBeNull();
    // the lease is dropped: the run that parked the goal can no longer heartbeat it
    expect(store.heartbeatGoal(goal.id, 'run-1')).toBe(false);
    // the second decision finds nothing to decide
    expect(store.leaveReview(goal.id, 'failed', { errorText: 'no' })).toBe(false);
    expect(store.get(goal.id)?.status).toBe('completed');
  });

  it('refuses a goal that is not in review', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    expect(store.leaveReview(goal.id, 'failed', { errorText: 'x' })).toBe(false);
    expect(store.get(goal.id)?.status).toBe('running');
  });

  it('records errorText for a rejection and outputPartial for an exhaustion', () => {
    const store = new ReviewGoalStore(':memory:');
    const a = parked(store);
    expect(store.leaveReview(a.id, 'failed', { errorText: 'wrong approach' })).toBe(true);
    expect(store.get(a.id)?.errorText).toBe('wrong approach');
    const b = parked(store);
    expect(
      store.leaveReview(b.id, 'exhausted', {
        outputPartial: 'best',
        verificationLevel: 'unverified',
      }),
    ).toBe(true);
    expect(store.get(b.id)?.outputPartial).toBe('best');
    expect(store.get(b.id)?.status).toBe('exhausted');
  });
});

describe('ReviewGoalStore.resumeFromReview', () => {
  it('takes a needs_review goal to running under the new lease, once', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    expect(store.resumeFromReview(goal.id, 'run-2')).toBe(true);
    expect(store.get(goal.id)?.status).toBe('running');
    expect(store.heartbeatGoal(goal.id, 'run-2')).toBe(true);
    expect(store.resumeFromReview(goal.id, 'run-3')).toBe(false);
    expect(store.heartbeatGoal(goal.id, 'run-1')).toBe(false);
  });
});

describe('ReviewGoalStore.recordRetry', () => {
  const rec = { kind: 'retry', note: 'n', decidedBy: 'me', via: 'cli' } as const;

  it('records the row and the event once per attempt', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    expect(store.recordRetry(goal.id, 1, rec, { note: 'n' })).toBe(true);
    expect(store.recordRetry(goal.id, 1, rec, { note: 'again' })).toBe(false);
    expect(store.listReviews(goal.id)).toHaveLength(1);
    const events = store.getEvents(goal.id).filter((e) => e.eventType === 'review_decided');
    expect(events.map((e) => e.payload)).toEqual([{ note: 'n', kind: 'retry', attemptN: 1 }]);
  });

  // E2 minor: a retry answers ONE review request. After a crash re-parks the attempt, the NEW
  // `review_requested` makes it retryable again; without one a second retry is still refused.
  it('lets a re-parked attempt be retried again after a new review_requested', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    store.appendEvent(goal.id, 'review_requested', { attemptN: 1 });
    expect(store.recordRetry(goal.id, 1, rec, { note: 'one' })).toBe(true);
    expect(store.recordRetry(goal.id, 1, rec, { note: 'dup' })).toBe(false);
    store.appendEvent(goal.id, 'review_requested', { attemptN: 1 });
    expect(store.recordRetry(goal.id, 1, rec, { note: 'two' })).toBe(true);
    expect(store.recordRetry(goal.id, 1, rec, { note: 'dup2' })).toBe(false);
    expect(store.listReviews(goal.id)).toHaveLength(2);
  });

  it('records nothing once the goal has left review', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    store.leaveReview(goal.id, 'completed');
    expect(store.recordRetry(goal.id, 1, rec, {})).toBe(false);
    expect(store.listReviews(goal.id)).toEqual([]);
    expect(store.getEvents(goal.id).some((e) => e.eventType === 'review_decided')).toBe(false);
  });
});

// m2: a decision's review row and its `review_decided` event are one write.
describe('ReviewGoalStore.recordReviewDecision', () => {
  const rec = { kind: 'reject_checks', note: 'no', decidedBy: 'u', via: 'cli' } as const;

  it('writes the review row and the event together', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    store.recordReviewDecision(goal.id, null, rec, { kind: 'reject_checks', runUnverified: true });
    expect(store.listReviews(goal.id).map((r) => r.kind)).toEqual(['reject_checks']);
    expect(
      store
        .getEvents(goal.id)
        .filter((e) => e.eventType === 'review_decided')
        .map((e) => e.payload),
    ).toEqual([{ kind: 'reject_checks', runUnverified: true }]);
  });

  it('leaves no review row when the event cannot be written', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    vi.spyOn(store, 'appendEvent').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => store.recordReviewDecision(goal.id, null, rec, { kind: 'reject_checks' })).toThrow(
      'disk full',
    );
    expect(store.listReviews(goal.id)).toEqual([]);
  });
});

// m8: the decision can require the goal's status inside the same transaction.
describe('ReviewGoalStore.recordReviewDecision requireStatus', () => {
  const rec = { kind: 'reject_checks', note: 'no', decidedBy: 'u', via: 'cli' } as const;

  it('writes nothing and throws when the goal is no longer in the required status', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    expect(() =>
      store.recordReviewDecision(
        goal.id,
        null,
        rec,
        { kind: 'reject_checks' },
        {
          requireStatus: 'awaiting_approval',
        },
      ),
    ).toThrow(expect.objectContaining({ code: 'goal_status_changed' }));
    expect(store.listReviews(goal.id)).toEqual([]);
    expect(store.getEvents(goal.id).some((e) => e.eventType === 'review_decided')).toBe(false);
  });
});

// m1: the lock, the approve row and the event are one write.
describe('ReviewGoalStore.lockChecksWithDecision', () => {
  const rec = { kind: 'approve_checks', note: '', decidedBy: 'u', via: 'cli' } as const;
  const lockOf = (goalId: string) => ({
    goalId,
    payload: { goalId } as never,
    payloadSha256: 'sha',
    approvedBy: 'u',
    approvedVia: 'cli' as const,
    tier: 'T0' as const,
  });

  it('writes lock, row and event together', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    store.lockChecksWithDecision(lockOf(goal.id), {}, rec, { kind: 'approve_checks' });
    expect(store.getLock(goal.id)).not.toBeNull();
    expect(store.listReviews(goal.id).map((r) => r.kind)).toEqual(['approve_checks']);
    expect(store.getEvents(goal.id).map((e) => e.eventType)).toEqual([
      'checks_locked',
      'review_decided',
    ]);
  });

  it('leaves no lock when the review event cannot be written', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    const real = store.appendEvent.bind(store);
    vi.spyOn(store, 'appendEvent').mockImplementation((id, t, p) => {
      if (t === 'review_decided') throw new Error('disk full');
      real(id, t, p);
    });
    expect(() =>
      store.lockChecksWithDecision(lockOf(goal.id), {}, rec, { kind: 'approve_checks' }),
    ).toThrow('disk full');
    expect(store.getLock(goal.id)).toBeNull();
    expect(store.listReviews(goal.id)).toEqual([]);
  });
});

// m-A (FINAL-FIX-2): a deny cancels the goal and records the decision in one transaction.
describe('ReviewGoalStore.cancelWithDecision', () => {
  const rec = { kind: 'reject_checks', note: 'no', decidedBy: 'u', via: 'web' } as const;
  const awaiting = (store: ReviewGoalStore) => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    store.updateStatus(goal.id, 'awaiting_approval');
    return goal;
  };

  it('cancels the goal and writes the row and event together', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = awaiting(store);
    expect(
      store.cancelWithDecision(goal.id, {
        attemptN: null,
        record: rec,
        payload: { kind: 'reject_checks' },
      }),
    ).toBe(true);
    expect(store.get(goal.id)?.status).toBe('cancelled');
    expect(store.listReviews(goal.id).map((r) => r.kind)).toEqual(['reject_checks']);
    expect(store.getEvents(goal.id).some((e) => e.eventType === 'review_decided')).toBe(true);
  });

  it('leaves the goal awaiting_approval when the review event cannot be written', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = awaiting(store);
    const real = store.appendEvent.bind(store);
    vi.spyOn(store, 'appendEvent').mockImplementation((id, t, p) => {
      if (t === 'review_decided') throw new Error('disk full');
      real(id, t, p);
    });
    expect(() =>
      store.cancelWithDecision(goal.id, { attemptN: null, record: rec, payload: {} }),
    ).toThrow('disk full');
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
    expect(store.listReviews(goal.id)).toEqual([]);
  });

  it('returns false and writes nothing when the goal is not awaiting_approval', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parked(store);
    expect(store.cancelWithDecision(goal.id, { attemptN: null, record: rec, payload: {} })).toBe(
      false,
    );
    expect(store.get(goal.id)?.status).toBe('needs_review');
    expect(store.listReviews(goal.id)).toEqual([]);
  });
});

// m-B (FINAL-FIX-2): run-unverified checks for a lock inside the transaction that records it.
describe('ReviewGoalStore.recordReviewDecision requireUnlocked', () => {
  it('writes nothing and throws GoalAlreadyLockedError when the goal has a lock', () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    store.updateStatus(goal.id, 'awaiting_approval');
    store.lockChecks(
      {
        goalId: goal.id,
        payload: { goalId: goal.id } as never,
        payloadSha256: 'sha',
        approvedBy: 'u',
        approvedVia: 'cli',
        tier: 'T0',
      },
      {},
    );
    expect(() =>
      store.recordReviewDecision(
        goal.id,
        null,
        { kind: 'reject_checks', note: '', decidedBy: 'u', via: 'cli' },
        { kind: 'reject_checks', runUnverified: true },
        { requireStatus: 'awaiting_approval', requireUnlocked: true },
      ),
    ).toThrow(expect.objectContaining({ name: 'GoalAlreadyLockedError' }));
    expect(store.listReviews(goal.id)).toEqual([]);
  });
});
