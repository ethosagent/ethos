import { describe, expect, it } from 'vitest';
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
