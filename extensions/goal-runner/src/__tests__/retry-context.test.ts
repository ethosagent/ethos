import type { GoalAttempt, Verdict } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { buildRetryContext } from '../retry-context';

const spec = { threshold: 0.8, checks: [], rubric: [] };

function attempt(verdict: Verdict): GoalAttempt {
  return {
    id: 'a1',
    goalId: 'g',
    n: 1,
    sessionKey: 's',
    outputMd: 'prior output',
    artifacts: null,
    verdict,
    strategyUsed: 'first',
    costUsd: null,
    traceId: null,
    startedAt: 0,
    completedAt: 1,
  };
}

const context = (verdict: Verdict) =>
  buildRetryContext({
    goalText: 'do it',
    spec,
    attempts: [attempt(verdict)],
    latestVerdict: verdict,
    strategy: 'patch',
  });

describe('buildRetryContext failing-check reason', () => {
  it('keeps the whole reason, with the report path, ahead of a truncated output tail', () => {
    const reason =
      'the unit tests pass: the junit report is missing: the check must write it to /out/junit.xml (for jest-junit set JEST_JUNIT_OUTPUT_FILE=/out/junit.xml)';
    const text = context({
      pass: false,
      score: 0,
      perCriterion: [
        {
          id: 'unit',
          method: 'sandbox',
          status: 'fail',
          pass: false,
          evidence: 'x',
          gap: `${reason}\nm npm warn deprecated inflight@1.0.6`,
        },
      ],
    } as unknown as Verdict);
    expect(text).toContain(reason);
    expect(text.indexOf(reason)).toBeLessThan(text.indexOf('npm warn deprecated'));
  });
});

describe('buildRetryContext strategy text', () => {
  it('does not claim a high score when a runner check failed', () => {
    // An empty rubric scores 1.0, so a failed executable check can still carry a perfect score.
    const text = context({
      pass: false,
      score: 1,
      perCriterion: [
        {
          id: 'done',
          method: 'sandbox',
          status: 'fail',
          pass: false,
          evidence: 'exit code 1',
          gap: 'done.txt exists: exit code 1, expected 0',
        },
      ],
    } as unknown as Verdict);
    expect(text).toContain('## Failing checks');
    expect(text).not.toContain('High score');
    expect(text).toContain('A locked check failed');
  });

  it('does not say "high score" at score 0 with no gaps; it lists the flag reason', () => {
    const text = context({
      score: 0,
      perCriterion: [],
      flags: ['workspace_not_committed'],
    } as unknown as Verdict);
    expect(text).not.toContain('High score');
    expect(text).toContain('git add -A && git commit');
    expect(text).toContain('did not pass');
  });

  it('does not say "high score" below the threshold even when a gap is listed', () => {
    const text = context({
      score: 0.3,
      perCriterion: [{ id: 'r1', method: 'llm', pass: false, score: 0.3, evidence: 'x', gap: 'g' }],
    } as unknown as Verdict);
    expect(text).not.toContain('High score');
  });

  it('keeps the high-score wording when the score meets the threshold and a gap is listed', () => {
    const text = context({
      pass: false,
      score: 0.85,
      perCriterion: [
        { id: 'r1', method: 'llm', pass: false, score: 0.4, evidence: 'meh', gap: 'tidy up' },
      ],
    } as unknown as Verdict);
    expect(text).toContain('High score with local gaps');
  });
});
