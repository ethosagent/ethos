import { describe, expect, it } from 'vitest';
import type { GoalEventType } from '../goal';
import { KNOWN_GOAL_STATUSES } from '../goal';
import {
  EXECUTABLE_CHECK_KINDS,
  type GoalReviewDecision,
  type GoalReviewKind,
  isExecutableCheckKind,
  type LockPayload,
  type SecretRefString,
  type VerifierSpec,
} from '../goal-verifier';

const spec: VerifierSpec = {
  version: 1,
  threshold: 0.8,
  rubric: [
    { id: 'r1', description: 'reads well', weight: 1, evidence: ['diff', 'files:src/a.ts'] },
  ],
  checks: [
    {
      id: 't1',
      description: 'unit tests',
      kind: 'test',
      run: 'pnpm vitest run',
      lockFiles: ['src/a.test.ts'],
      report: 'junit',
    },
    {
      id: 'c1',
      description: 'cmd',
      kind: 'command',
      run: 'echo hi',
      stdout: { op: 'contains', value: 'hi' },
    },
    {
      id: 'h1',
      description: 'http',
      kind: 'http',
      method: 'GET',
      url: 'https://x.test',
      expectStatus: [200],
    },
    {
      id: 's1',
      description: 'sql',
      kind: 'sql',
      driver: 'sqlite',
      dsn: '${secrets:DB}',
      query: 'SELECT 1',
      expect: { op: 'number', cmp: '==', value: 1 },
    },
    { id: 'f1', description: 'file', kind: 'file', path: 'out.txt', exists: true },
  ],
};

describe('goal-verifier types', () => {
  it('accepts a spec with all five check kinds', () => {
    expect(spec.checks.map((c) => c.kind)).toEqual(EXECUTABLE_CHECK_KINDS);
  });

  it('rejects a plain string as a SecretRefString', () => {
    // @ts-expect-error a bare string is not a `${secrets:NAME}` ref
    const bad: SecretRefString = 'plain';
    expect(bad).toBe('plain');
  });

  it('lists all 12 goal statuses', () => {
    expect(KNOWN_GOAL_STATUSES).toHaveLength(12);
    expect(new Set(KNOWN_GOAL_STATUSES).size).toBe(12);
    expect(KNOWN_GOAL_STATUSES).toContain('awaiting_approval');
    expect(KNOWN_GOAL_STATUSES).toContain('needs_review');
  });

  it('narrows executable check kinds', () => {
    expect(isExecutableCheckKind('sql')).toBe(true);
    expect(isExecutableCheckKind('rubric')).toBe(false);
    expect(isExecutableCheckKind(undefined)).toBe(false);
  });

  it('keeps the user-facing review decision to three kinds', () => {
    const d: GoalReviewDecision = { kind: 'accept', note: '', decidedBy: 'u', via: 'web' };
    const bad: GoalReviewDecision = {
      // @ts-expect-error approve_checks is internal, not a user-facing decision kind
      kind: 'approve_checks',
      note: '',
      decidedBy: 'u',
      via: 'web',
    };
    const k: GoalReviewKind = 'reopen';
    expect([d.kind, bad.kind, k]).toHaveLength(3);
  });

  it('carries the new event types and a LockPayload shape', () => {
    const e: GoalEventType[] = [
      'checks_drafted',
      'checks_locked',
      'verify_start',
      'verify_done',
      'review_requested',
      'review_decided',
      'lock_violation',
      'review_started',
    ];
    const lock: LockPayload = {
      v: 1,
      goalId: 'g',
      goalTextSha256: 'x',
      spec,
      lockedFiles: [],
      baseline: { gitHead: null, manifestSha256: 'm' },
      sandbox: { image: 'img@sha256:1', imagesByDriver: {} },
      judge: { panel: [{ alias: 'a', family: 'f' }] },
      tier: 'T0',
    };
    expect(e).toHaveLength(8);
    expect(lock.v).toBe(1);
  });
});
