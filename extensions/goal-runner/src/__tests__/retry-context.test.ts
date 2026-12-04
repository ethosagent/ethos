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

  it('keeps the high-score wording when no runner check failed', () => {
    const text = context({
      pass: false,
      score: 0.7,
      perCriterion: [{ id: 'r1', method: 'llm', pass: false, score: 0.4, evidence: 'meh' }],
    } as unknown as Verdict);
    expect(text).toContain('High score with local gaps');
  });
});
