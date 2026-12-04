import { KNOWN_GOAL_STATUSES } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { goals } from '../routes/ops';
import { GoalStatusSchema, VerifierSpecSchema } from '../schema/goals-jobs';

const baseSpec = {
  version: 1,
  checks: [
    {
      id: 'db-rows',
      description: 'rows exist',
      kind: 'sql',
      driver: 'postgres',
      dsn: '${secrets:PG_DSN}',
      query: 'SELECT count(*) FROM users',
      expect: { op: 'number', cmp: '>', value: 0 },
    },
  ],
  rubric: [],
  threshold: 0.8,
};

describe('verifier wire schemas', () => {
  it('GoalStatusSchema matches KNOWN_GOAL_STATUSES', () => {
    expect([...GoalStatusSchema.options].sort()).toEqual([...KNOWN_GOAL_STATUSES].sort());
  });

  it('VerifierSpecSchema accepts a secret-ref DSN', () => {
    expect(VerifierSpecSchema.safeParse(baseSpec).success).toBe(true);
  });

  it('VerifierSpecSchema rejects inline DSN', () => {
    const bad = {
      ...baseSpec,
      checks: [{ ...baseSpec.checks[0], dsn: 'postgres://user:pw@host/db' }],
    };
    expect(VerifierSpecSchema.safeParse(bad).success).toBe(false);
  });

  it('VerifierSpecSchema rejects inline env values', () => {
    const bad = {
      ...baseSpec,
      checks: [
        {
          id: 'cmd',
          description: 'runs',
          kind: 'command',
          run: 'true',
          env: { TOKEN: 'abc123' },
        },
      ],
    };
    expect(VerifierSpecSchema.safeParse(bad).success).toBe(false);
  });

  it('approve input requires draftSha256', () => {
    const schema = goals.checks.approve['~orpc'].inputSchema;
    expect(schema).toBeDefined();
    const ok = { id: 'g1', rev: 2, draftSha256: 'abc' };
    expect(schema?.['~standard'].validate(ok)).toMatchObject({ value: ok });
    const res = schema?.['~standard'].validate({ id: 'g1', rev: 2 });
    expect(res).toHaveProperty('issues');
  });
});
