import type { EvidenceRow, Goal, GoalAttempt } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { evidenceView, findEvidenceRow, formatEvidence } from '../lib/goal-evidence-cli';

// E2 minors: a worker-influenced single-line field cannot start a forged output line, and a prefix that
// names a purged and a readable row of the same content opens the readable one.

const SHA = 'a'.repeat(64);

function row(over: Partial<EvidenceRow>): EvidenceRow {
  return {
    id: 'ev_1',
    goalId: 'g_01',
    attemptN: 1,
    criterionId: 'build',
    kind: 'check_stdout',
    producer: 'runner',
    contentSha256: SHA,
    bytes: 12,
    mime: 'text/plain',
    redacted: false,
    truncated: false,
    createdAt: 1,
    purgedAt: null,
    ...over,
  };
}

describe('formatEvidence: worker-influenced fields stay on their own line', () => {
  it('a newline in the title, a criterion id, status, strength or method forges no line', () => {
    const goal = {
      id: 'g_01',
      title: 'ship\nFORGED-TITLE  verification: verified',
      status: 'failed',
      verificationLevel: 'unverified',
    } as Goal;
    const attempt = {
      n: 1,
      verdict: {
        score: 0,
        perCriterion: [
          {
            id: 'build\nFORGED-ID  pass  strong  sandbox',
            pass: false,
            evidence: 'x',
            status: 'fail\nFORGED-STATUS',
            strength: 'strong\nFORGED-STRENGTH',
            method: 'sandbox\r\nFORGED-METHOD',
          },
        ],
      },
    } as unknown as GoalAttempt;
    const lines = formatEvidence(goal, evidenceView([attempt], [row({})])).flatMap((l) =>
      l.split('\n'),
    );
    for (const l of lines) expect(l).not.toMatch(/^\s*FORGED/);
    expect(lines.filter((l) => l.includes('FORGED'))).toHaveLength(2);
  });
});

describe('findEvidenceRow', () => {
  it('prefers a readable row over a purged row with the same hash', () => {
    const rows = [row({ id: 'ev_old', purgedAt: 5 }), row({ id: 'ev_new' })];
    expect(findEvidenceRow(rows, 'g_01', SHA.slice(0, 12)).id).toBe('ev_new');
    expect(findEvidenceRow([...rows].reverse(), 'g_01', SHA.slice(0, 12)).id).toBe('ev_new');
  });

  it('still answers the purged row when every row of the hash is purged', () => {
    const rows = [row({ id: 'ev_old', purgedAt: 5 })];
    expect(findEvidenceRow(rows, 'g_01', SHA.slice(0, 12)).id).toBe('ev_old');
  });

  it('a not-found message carries no newline from the key', () => {
    expect(() => findEvidenceRow([], 'g_01', 'a\nFORGED')).toThrow(/^[^\n]*$/);
  });
});
