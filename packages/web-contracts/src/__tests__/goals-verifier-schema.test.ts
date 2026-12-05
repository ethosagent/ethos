import { KNOWN_GOAL_STATUSES, type VerifierSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { goals } from '../routes/ops';
import {
  CreatorSpecSchema,
  GoalCheckDraftSchema,
  GoalStatusSchema,
  VerifierSpecSchema,
  type VerifierSpecWire,
} from '../schema/goals-jobs';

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

describe('CreatorSpecSchema', () => {
  it('is VerifierSpecSchema with version and threshold optional, and nothing else loosened', () => {
    const { version: _v, threshold: _t, ...bare } = baseSpec;
    expect(CreatorSpecSchema.safeParse(bare).success).toBe(true);
    expect(CreatorSpecSchema.safeParse(baseSpec).success).toBe(true);
    expect(VerifierSpecSchema.safeParse(bare).success).toBe(false);
    expect(CreatorSpecSchema.safeParse({ ...bare, version: 2 }).success).toBe(false);
    expect(CreatorSpecSchema.safeParse({ ...bare, checks: 'x' }).success).toBe(false);
  });

  it('goals.create accepts a creator spec without version or threshold', () => {
    const { version: _v, threshold: _t, ...bare } = baseSpec;
    const input = { personalityId: 'p', goalText: 't', verifierSpec: bare };
    const res = goals.create['~orpc'].inputSchema?.['~standard'].validate(input);
    expect(res).not.toHaveProperty('issues');
  });
});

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
    const ok = { id: 'g1', rev: 2, draftSha256: 'a'.repeat(64) };
    expect(schema?.['~standard'].validate(ok)).toMatchObject({ value: ok });
    const res = schema?.['~standard'].validate({ id: 'g1', rev: 2 });
    expect(res).toHaveProperty('issues');
  });
});

// Compile-time guard (A2 carry): the wire spec is assignable to the domain spec with no cast. If a
// wire schema widens past `VerifierSpec` (a plain string where a template literal is required), this
// file stops compiling under `pnpm typecheck`.
const wireSpecToDomain = (s: VerifierSpecWire): VerifierSpec => s;

describe('VerifierSpecWire is a VerifierSpec', () => {
  it('assigns without a cast (compile-time) and bounds the draft fields', () => {
    expect(typeof wireSpecToDomain).toBe('function');
    const sha = 'a'.repeat(64);
    const draft = {
      goalId: 'g1',
      rev: 1,
      spec: baseSpec,
      draftSha256: sha,
      draftedBy: 'agent',
      notes: null,
      createdAt: 1,
    };
    expect(GoalCheckDraftSchema.safeParse(draft).success).toBe(true);
    expect(GoalCheckDraftSchema.safeParse({ ...draft, rev: 0 }).success).toBe(false);
    expect(GoalCheckDraftSchema.safeParse({ ...draft, draftSha256: 'xyz' }).success).toBe(false);
  });
});

describe('published JSON Schema keeps the tight patterns', () => {
  // The template literals give the wire spec its type; `.meta({ pattern })` keeps the published schema
  // as strict as the runtime check (goals-jobs.ts SecretRefSchema, RubricItemSchema).
  const json = JSON.stringify(z.toJSONSchema(VerifierSpecSchema, { io: 'input' }));

  it('secret references forbid `}` and whitespace in the name', () => {
    expect(json).toContain('"pattern":"^\\\\$\\\\{secrets:[^}\\\\s]+\\\\}$"');
    expect(json).not.toContain('[\\\\s\\\\S]{0,}');
  });

  it('the secret-reference refine rejects names with `}` or whitespace, or no name, at runtime', () => {
    const withDsn = (dsn: string) =>
      VerifierSpecSchema.safeParse({
        ...baseSpec,
        checks: [{ ...baseSpec.checks[0], dsn }],
      }).success;
    // biome-ignore lint/suspicious/noTemplateCurlyInString: secret references
    expect(withDsn('${secrets:PG_DSN}')).toBe(true);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: secret references
    for (const bad of ['${secrets:a b}', '${secrets:}', '${secrets:a}b}', '${secrets:a\n}']) {
      expect(withDsn(bad)).toBe(false);
    }
  });

  it('rubric file evidence must start with files:', () => {
    expect(json).toContain('"pattern":"^files:"');
  });
});
