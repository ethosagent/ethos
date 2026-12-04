import { EthosError, type Goal } from '@ethosagent/types';
import { ReviewServiceError } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { type GoalsCommandDeps, runGoalsCommand } from '../commands/goals';

// ethos goals review <id> [accept|reject|retry] [--note <text>]: the CLI face of a person's decision on a
// needs_review goal. The decision is `GoalReviewService.decideReview`, injected.

const parked = { id: 'g_01', title: 'ship it', status: 'needs_review', maxAttempts: 3 } as Goal;

function setup(opts?: {
  status?: Goal['status'];
  decide?: () => Promise<Goal>;
  hostRunning?: boolean;
}) {
  const goal = { ...parked, status: opts?.status ?? 'needs_review' } as Goal;
  const decideReview = vi.fn(
    opts?.decide ?? (async () => ({ ...goal, status: 'completed' }) as Goal),
  );
  const markReviewStarted = vi.fn();
  const lines: string[] = [];
  const errs: string[] = [];
  const deps: GoalsCommandDeps = {
    store: {
      get: (id: string) => (id === 'g_01' ? goal : null),
      latestDraft: () => null,
      getLock: () => null,
      getAttempts: () => [
        {
          n: 2,
          verdict: {
            score: 0.4,
            perCriterion: [
              { id: 'build', pass: true, evidence: 'ok', status: 'pass' },
              { id: 'readable', pass: false, evidence: 'j1 yes, j0 no', status: 'contested' },
            ],
          },
        },
      ],
      getEvents: () => [
        {
          id: 1,
          goalId: 'g_01',
          seq: 1,
          eventType: 'review_requested',
          payload: { reason: 'judges disagree on readable', attemptN: 2 },
          createdAt: 1,
        },
      ],
      listEvidence: () => [{ id: 'ev_1', kind: 'judge_rationale', producer: 'judge', bytes: 12 }],
    } as never,
    review: { approveDraft: vi.fn(), rejectDraft: vi.fn(), decideReview, markReviewStarted },
    dockerAvailable: async () => true,
    ...(opts?.hostRunning === undefined ? {} : { hostRunning: () => opts.hostRunning === true }),
    out: (l) => lines.push(l),
    err: (l) => errs.push(l),
  };
  return { deps, lines, errs, decideReview, markReviewStarted };
}

describe('ethos goals review', () => {
  it('with no decision it shows the review and records the first look', async () => {
    const { deps, lines, markReviewStarted, decideReview } = setup();
    expect(await runGoalsCommand(['review', 'g_01'], deps)).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('judges disagree on readable');
    expect(text).toContain('attempt 2');
    expect(text).toContain('readable');
    expect(text).toContain('contested');
    expect(text).toContain('ev_1');
    expect(text).toContain('ethos goals review g_01 accept|reject|retry');
    expect(markReviewStarted).toHaveBeenCalledWith('g_01', 'cli');
    expect(decideReview).not.toHaveBeenCalled();
  });

  it('accept forwards the note as the cli actor', async () => {
    const { deps, lines, decideReview } = setup();
    expect(
      await runGoalsCommand(['review', 'g_01', 'accept', '--note', 'checked by hand'], deps),
    ).toBe(0);
    expect(decideReview).toHaveBeenCalledWith({
      goalId: 'g_01',
      kind: 'accept',
      note: 'checked by hand',
      actor: 'cli',
      via: 'cli',
    });
    expect(lines.join('\n')).toContain('completed');
  });

  it('reject and retry are decisions too; retry says a host starts the next attempt', async () => {
    const { deps, lines, decideReview } = setup({
      decide: async () => ({ ...parked, status: 'needs_review' }) as Goal,
      hostRunning: true,
    });
    expect(await runGoalsCommand(['review', 'g_01', 'retry', '--note', 'edge case'], deps)).toBe(0);
    expect(decideReview).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'retry', note: 'edge case' }),
    );
    expect(lines.join('\n')).toContain('running Ethos host');
    expect(await runGoalsCommand(['review', 'g_01', 'reject'], deps)).toBe(0);
    expect(decideReview).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'reject', note: '' }),
    );
  });

  it('prints --json for a decision', async () => {
    const { deps, lines } = setup();
    expect(await runGoalsCommand(['review', 'g_01', 'accept', '--json'], deps)).toBe(0);
    expect(JSON.parse(lines.join('\n'))).toMatchObject({
      ok: true,
      goal: { id: 'g_01', status: 'completed' },
    });
  });

  it('a goal that is not in review exits 2 (the state moved), like a stale approval', async () => {
    const { deps, errs } = setup({
      decide: async () => {
        throw new ReviewServiceError('bad_state', 'goal g_01 is running, not needs_review');
      },
    });
    expect(await runGoalsCommand(['review', 'g_01', 'accept'], deps)).toBe(2);
    expect(errs.join('\n')).toContain('not needs_review');
  });

  it('viewing a goal that is not in review exits 2 and an unknown goal is NOT_FOUND', async () => {
    const running = setup({ status: 'running' });
    expect(await runGoalsCommand(['review', 'g_01'], running.deps)).toBe(2);
    expect(running.markReviewStarted).not.toHaveBeenCalled();
    const { deps } = setup();
    await expect(runGoalsCommand(['review', 'nope'], deps)).rejects.toBeInstanceOf(EthosError);
  });

  it('a bad decision word or a missing --note value is a usage error', async () => {
    const { deps } = setup();
    await expect(runGoalsCommand(['review', 'g_01', 'maybe'], deps)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      runGoalsCommand(['review', 'g_01', 'accept', '--note'], deps),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });
});
