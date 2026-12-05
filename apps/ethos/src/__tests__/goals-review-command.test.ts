import { EthosError, type Goal } from '@ethosagent/types';
import { ReviewServiceError } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { type GoalsCommandDeps, runGoalsCommand } from '../commands/goals';
import { formatReview } from '../lib/goal-review-cli';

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
  const reopen = vi.fn(async () => ({ ...parked, status: 'completed' }) as Goal);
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
    review: {
      approveDraft: vi.fn(),
      rejectDraft: vi.fn(),
      decideReview,
      markReviewStarted,
      reopen,
    },
    dockerAvailable: async () => true,
    ...(opts?.hostRunning === undefined ? {} : { hostRunning: () => opts.hostRunning === true }),
    out: (l) => lines.push(l),
    err: (l) => errs.push(l),
  };
  return { deps, lines, errs, decideReview, markReviewStarted, reopen };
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

  it('a decision word after the flags, or a second word, is a usage error, never a silent view', async () => {
    const { deps, decideReview, markReviewStarted } = setup();
    for (const argv of [
      ['review', 'g_01', '--note', 'n', 'accept'],
      ['review', 'g_01', 'accept', 'reject'],
      ['review', 'g_01', 'accept', 'extra'],
    ]) {
      await expect(runGoalsCommand(argv, deps)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(decideReview).not.toHaveBeenCalled();
    expect(markReviewStarted).not.toHaveBeenCalled();
    // a flag before nothing else still shows the review
    expect(await runGoalsCommand(['review', 'g_01', '--note', 'n'], deps)).toBe(0);
  });

  it('a host that cannot decide a review exits 1, not the "moved" exit 2', async () => {
    const { deps, errs } = setup({
      decide: async () => {
        throw new ReviewServiceError('unavailable', 'this host cannot decide a review');
      },
    });
    expect(await runGoalsCommand(['review', 'g_01', 'accept'], deps)).toBe(1);
    expect(errs.join('\n')).toContain('cannot decide');
  });
});

// M4: every worker-influenced field of the review is ONE line (`oneLine`, goal-review-cli.ts), so a worker
// file name or evidence text with a newline cannot forge a "Retry recorded" / "Decide with" line.
describe('formatReview', () => {
  it('prints title, reason, criterion id and evidence on one line each', () => {
    const forged = 'x\nRetry recorded: forged';
    const lines = formatReview(
      { id: 'g_01', title: `t${'\n'}Goal forged`, maxAttempts: 3 } as Goal,
      {
        reason: `test_infra_changed: non-canonical path: ${forged}`,
        attemptN: 1,
        verdict: {
          score: 0.2,
          perCriterion: [
            { id: `c${'\n'}Why: forged`, pass: false, evidence: forged, status: 'fail' },
          ],
        },
        evidence: [],
        pendingRetry: false,
      } as never,
      'ethos goals review g_01 accept',
    );
    for (const line of lines) expect(line).not.toMatch(/\n/);
    expect(lines.some((l) => l.startsWith('Retry recorded'))).toBe(false);
    expect(lines.filter((l) => l.startsWith('Goal '))).toHaveLength(1);
    expect(lines.filter((l) => l.trimStart().startsWith('Why:'))).toHaveLength(1);
    expect(lines.join('\n').split('\n')).toHaveLength(lines.length);
  });
});

describe('ethos goals reopen', () => {
  it('reopens through the review service as the cli actor', async () => {
    const { deps, lines, reopen } = setup({ status: 'completed' });
    expect(await runGoalsCommand(['reopen', 'g_01', '--reason', 'tests were skipped'], deps)).toBe(
      0,
    );
    expect(reopen).toHaveBeenCalledWith({
      goalId: 'g_01',
      reason: 'tests were skipped',
      actor: 'cli',
      via: 'cli',
    });
    expect(lines.join('\n')).toContain('Reopen recorded for goal g_01');
  });

  it('needs a reason', async () => {
    const { deps, reopen } = setup({ status: 'completed' });
    await expect(runGoalsCommand(['reopen', 'g_01'], deps)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(runGoalsCommand(['reopen', 'g_01', '--reason'], deps)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    expect(reopen).not.toHaveBeenCalled();
  });

  it('a stray positional (an unquoted multi-word reason) is a usage error, nothing is recorded', async () => {
    const { deps, reopen } = setup({ status: 'completed' });
    await expect(
      runGoalsCommand(['reopen', 'g_01', '--reason', 'tests', 'were', 'skipped'], deps),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      runGoalsCommand(['reopen', 'g_01', 'junk', '--reason', 'tests were skipped'], deps),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(reopen).not.toHaveBeenCalled();
  });

  it('a goal that is not completed, or was already reopened, exits 2 with the reason', async () => {
    const { deps, errs, reopen } = setup({ status: 'completed' });
    reopen.mockRejectedValueOnce(
      new ReviewServiceError('bad_state', 'goal g_01 was already reopened'),
    );
    expect(await runGoalsCommand(['reopen', 'g_01', '--reason', 'again'], deps)).toBe(2);
    expect(errs.join('\n')).toContain('already reopened');
  });

  it('an unknown goal is NOT_FOUND', async () => {
    const { deps, reopen } = setup({ status: 'completed' });
    reopen.mockRejectedValueOnce(new ReviewServiceError('not_found', 'goal nope not found'));
    await expect(runGoalsCommand(['reopen', 'nope', '--reason', 'x'], deps)).rejects.toBeInstanceOf(
      EthosError,
    );
  });
});
