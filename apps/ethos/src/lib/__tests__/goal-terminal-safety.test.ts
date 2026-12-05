import type { Goal } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { formatReview, plain } from '../goal-review-cli';

// Worker-influenced text printed by `ethos goals review` and `/goal review` carries no terminal control.

describe('plain', () => {
  it('drops ESC, BEL and other control or bidi characters, keeps tab, newline and unicode', () => {
    expect(plain('a\u001b[31mred\u0007b\u0000c\td\ne é 日本\u202e!')).toBe(
      'a[31mredbc\td\ne é 日本!',
    );
  });
});

describe('formatReview', () => {
  it('prints no escape from a criterion evidence line, the reason or the title', () => {
    const goal = { id: 'g_1', title: 'ti\u001b[2Jtle', maxAttempts: 3 } as Goal;
    const lines = formatReview(
      goal,
      {
        reason: 'why\u001b]0;x\u0007',
        attemptN: 1,
        pendingRetry: false,
        verdict: {
          score: 0.2,
          perCriterion: [{ id: 'c', status: 'fail', evidence: 'bad\u001b[31m\u0008 news' }],
        },
        evidence: [],
      },
      'hint',
    );
    const text = lines.join('\n');
    expect(text).toContain('bad[31m news');
    expect(text).toContain('ti[2Jtle');
    expect(text.includes('\u001b')).toBe(false);
    expect(text.includes('\u0007')).toBe(false);
    expect(text.includes('\u0008')).toBe(false);
  });

  it('says a retry is recorded instead of offering the decisions again', () => {
    const goal = { id: 'g_1', title: 't', maxAttempts: 3 } as Goal;
    const text = formatReview(
      goal,
      { reason: 'r', attemptN: 1, pendingRetry: true, verdict: null, evidence: [] },
      'hint',
    ).join('\n');
    expect(text).toContain('Retry recorded');
    expect(text).not.toContain('Decide with');
  });
});
