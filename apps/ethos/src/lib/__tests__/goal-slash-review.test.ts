import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import type { Goal } from '@ethosagent/types';
import { ReviewServiceError } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type LoopGoals, runGoalSlash } from '../goal-slash';

// /goal review <id> [accept|reject|retry] [note]: the chat face of `ethos goals review`.

const c = { reset: '', dim: '', green: '', red: '', yellow: '' };

describe('/goal review', () => {
  let store: ReviewGoalStore;
  let printed: string;
  let goal: Goal;
  const out = (s: string) => {
    printed += s;
  };
  const decideReview = vi.fn();
  const markReviewStarted = vi.fn();
  const goals = (): LoopGoals => ({
    store,
    executor: {
      canExecute: () => true,
      startGoal: async () => {},
      steer: () => true,
      cancel: () => true,
      resume: async () => true,
    },
    verification: store,
    review: {
      approveDraft: vi.fn(),
      rejectDraft: vi.fn(),
      decideReview,
      markReviewStarted,
      reopen: vi.fn(),
    },
  });
  const run = (arg: string) => runGoalSlash(arg, { goals: goals(), personalityId: 'p', out, c });

  beforeEach(() => {
    store = new ReviewGoalStore(':memory:');
    printed = '';
    decideReview.mockReset();
    markReviewStarted.mockReset();
    goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 'ship it',
      goalText: 'g',
    });
    store.claimGoal(goal.id, 'r');
    store.updateRunStatus(goal.id, 'r', 'needs_review');
    store.appendEvent(goal.id, 'review_requested', { reason: 'judges disagree', attemptN: 1 });
  });
  afterEach(() => store.close());

  it('shows the review and records the first look', async () => {
    await run(`review ${goal.id}`);
    expect(printed).toContain('judges disagree');
    expect(printed).toContain(`/goal review ${goal.id} accept|reject|retry`);
    expect(markReviewStarted).toHaveBeenCalledWith(goal.id, 'cli');
  });

  it('decides with the rest of the line as the note', async () => {
    decideReview.mockResolvedValue({ ...goal, status: 'completed' });
    await run(`review ${goal.id} accept looks right to me`);
    expect(decideReview).toHaveBeenCalledWith({
      goalId: goal.id,
      kind: 'accept',
      note: 'looks right to me',
      actor: 'cli',
      via: 'cli',
    });
    expect(printed).toContain('completed');
  });

  it('prints a refusal instead of throwing', async () => {
    decideReview.mockRejectedValue(
      new ReviewServiceError('bad_state', 'goal x is running, not needs_review'),
    );
    await run(`review ${goal.id} reject`);
    expect(printed).toContain('not needs_review');
  });

  it('says what is missing', async () => {
    await run(`review ${goal.id} maybe`);
    expect(printed).toContain('Usage: /goal review <id>');
    expect(decideReview).not.toHaveBeenCalled();
  });

  it('goal text that merely starts with the word review still creates a goal', async () => {
    await run('review this repository');
    expect(store.list().some((g) => g.goalText === 'review this repository')).toBe(true);
    expect(decideReview).not.toHaveBeenCalled();
  });

  it('is unavailable without a review service', async () => {
    await runGoalSlash(`review ${goal.id}`, {
      goals: { ...goals(), review: undefined },
      personalityId: 'p',
      out,
      c,
    });
    expect(printed).toContain('not available');
  });
});
