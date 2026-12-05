import type { EvidenceRow, Goal, GoalAttempt, GoalEvent } from '@ethosagent/types';
import { ReviewServiceError } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import {
  GoalReviewApiError,
  type GoalReviewPort,
  GoalReviewWebService,
} from '../services/goal-review.service';

// The web face of a person's decision on a needs_review goal: `goals.review.get` and `goals.review.decide`.

const parked = { id: 'g1', status: 'needs_review', personalityId: 'p' } as unknown as Goal;
const ev = (n: number): GoalEvent =>
  ({
    id: n,
    goalId: 'g1',
    seq: n,
    eventType: 'review_requested',
    payload: { reason: 'judges disagree', attemptN: 2 },
    createdAt: n,
  }) as GoalEvent;
const verdict = { score: 0.4, perCriterion: [] };
const attempts = [
  { n: 1, verdict: null },
  { n: 2, verdict },
] as unknown as GoalAttempt[];
const rows = [{ id: 'e1', kind: 'junit' }] as unknown as EvidenceRow[];

function setup(goal: Goal | null = parked, over: Partial<GoalReviewPort> = {}) {
  const listEvidence = vi.fn(() => rows);
  const review: GoalReviewPort = {
    approveDraft: vi.fn(),
    rejectDraft: vi.fn(),
    decideReview: vi.fn(async () => ({ ...parked, status: 'completed' }) as Goal),
    markReviewStarted: vi.fn(),
    reopen: vi.fn(),
    ...over,
  };
  const svc = new GoalReviewWebService({
    store: {
      get: (id) => (id === 'g1' ? goal : null),
      getAttempts: () => attempts,
      getEvents: () => [ev(1), ev(2)],
      listEvidence,
      latestDraft: () => null,
      getLock: () => null,
      saveDraft: vi.fn() as never,
    },
    review,
    dockerAvailable: async () => true,
    configuredDrivers: () => new Set(),
  });
  return { svc, review, listEvidence };
}

describe('GoalReviewWebService.reviewGet', () => {
  it('returns the reason, the attempt under review, its verdict and evidence, and marks the review started', async () => {
    const { svc, review, listEvidence } = setup();
    const view = await svc.reviewGet('g1');
    expect(view).toEqual({
      reason: 'judges disagree',
      attemptN: 2,
      verdict,
      evidence: rows,
      pendingRetry: false,
    });
    expect(listEvidence).toHaveBeenCalledWith('g1', { attemptN: 2 });
    expect(review.markReviewStarted).toHaveBeenCalledWith('g1', 'web');
  });

  it('a goal that is not in review is a 409, and nothing is marked started', async () => {
    const { svc, review } = setup({ ...parked, status: 'running' } as Goal);
    await expect(svc.reviewGet('g1')).rejects.toMatchObject({ status: 409 });
    expect(review.markReviewStarted).not.toHaveBeenCalled();
  });

  it('an unknown goal is a 404', async () => {
    const { svc } = setup(null);
    await expect(svc.reviewGet('g1')).rejects.toMatchObject({ status: 404 });
  });
});

describe('GoalReviewWebService.decide', () => {
  it('forwards the decision as the web actor and returns the goal', async () => {
    const { svc, review } = setup();
    const out = await svc.decide({ id: 'g1', kind: 'accept', note: 'ok' });
    expect(review.decideReview).toHaveBeenCalledWith({
      goalId: 'g1',
      kind: 'accept',
      note: 'ok',
      actor: 'web',
      via: 'web',
    });
    expect(out.goal.status).toBe('completed');
  });

  it('decide on a non-review goal -> 409', async () => {
    const { svc } = setup(parked, {
      decideReview: vi.fn(async () => {
        throw new ReviewServiceError('bad_state', 'goal g1 is running, not needs_review');
      }),
    });
    const err = await svc.decide({ id: 'g1', kind: 'reject', note: '' }).catch((e) => e);
    expect(err).toBeInstanceOf(GoalReviewApiError);
    expect(err).toMatchObject({ status: 409, orpcCode: 'CONFLICT', reviewCode: 'bad_state' });
  });
});
