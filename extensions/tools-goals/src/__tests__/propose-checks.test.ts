import { canonicalJson, sha256Hex } from '@ethosagent/goal-verifier';
import type {
  GoalCheckDraft,
  GoalStore,
  GoalVerificationStore,
  Tool,
  ToolContext,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  createGoalTools,
  type GoalVerifierMode,
  goalIdFromPlanSession,
  type ProposeChecksDeps,
} from '../index';

const GOOD = {
  checks: [
    {
      id: 'unit',
      kind: 'command',
      description: 'echo prints ok',
      run: 'echo ok',
      stdout: { op: 'contains', value: 'ok' },
    },
  ],
  rubric: [
    { id: 'clean', description: 'Code is readable', weight: 1, evidence: ['diff'] as string[] },
  ],
  threshold: 0.8,
};

function setup(
  mode: GoalVerifierMode = 'optional',
  status = 'planning',
  locked = false,
  creatorDraft = false,
  origin?: string,
) {
  const drafts: GoalCheckDraft[] = [];
  const saveDraft = (input: Omit<GoalCheckDraft, 'rev' | 'createdAt'>): GoalCheckDraft => {
    const d: GoalCheckDraft = { ...input, rev: drafts.length + 1, createdAt: 1 };
    drafts.push(d);
    return d;
  };
  const verification = {
    saveDraft,
    getLock: () => (locked ? ({ goalId: 'g1' } as unknown) : null),
    latestDraft: () =>
      creatorDraft
        ? ({ goalId: 'g1', rev: 1, draftedBy: 'creator' } as unknown)
        : (drafts[drafts.length - 1] ?? null),
  } as unknown as GoalVerificationStore;
  const goals = {
    get: (id: string) => (id === 'g1' ? { id, status, ...(origin ? { origin } : {}) } : null),
  } as unknown as GoalStore;
  const deps: ProposeChecksDeps = {
    verification,
    goals,
    mode: () => mode,
    configuredDrivers: new Set<string>(),
  };
  const tool = createGoalTools(goals, undefined, undefined, deps).find(
    (t) => t.name === 'goal_propose_checks',
  ) as Tool<unknown>;
  return { tool, drafts };
}

function ctx(sessionKey: string): ToolContext {
  return { sessionKey, personalityId: 'eng' } as unknown as ToolContext;
}

describe('goal_propose_checks scope', () => {
  it('writes only for the calling session goal; a goalId argument for another goal is ignored', async () => {
    const { tool, drafts } = setup();
    const res = await tool.execute({ ...GOOD, goalId: 'g2', goal_id: 'g2' }, ctx('goal:g1:plan'));
    expect(res.ok).toBe(true);
    expect(drafts.map((d) => d.goalId)).toEqual(['g1']);
  });

  it('refuses a session that is not a planning session of a goal', async () => {
    const { tool, drafts } = setup();
    const res = await tool.execute(GOOD, ctx('goal:g2:attempt-1'));
    expect(res.ok).toBe(false);
    expect(drafts).toEqual([]);
  });
});

describe('goalIdFromPlanSession', () => {
  it('extracts the goal id from a planning session key only', () => {
    expect(goalIdFromPlanSession('goal:g1:plan')).toBe('g1');
    expect(goalIdFromPlanSession('goal:g1:attempt-1')).toBeNull();
    expect(goalIdFromPlanSession('cli:default')).toBeNull();
    expect(goalIdFromPlanSession('goal::plan')).toBeNull();
    expect(goalIdFromPlanSession('goal:a:b:plan')).toBeNull();
  });
});

describe('goal_propose_checks', () => {
  it('is not registered without verifier deps', () => {
    const tools = createGoalTools({} as unknown as GoalStore);
    expect(tools.some((t) => t.name === 'goal_propose_checks')).toBe(false);
  });

  it('propose_checks refuses outside a planning session', async () => {
    const { tool, drafts } = setup();
    for (const key of ['goal:g1:attempt-1', 'cli:default', 'goal:g1:plan:extra']) {
      const res = await tool.execute(GOOD, ctx(key));
      expect(res).toMatchObject({ ok: false, code: 'not_available' });
    }
    expect(drafts).toHaveLength(0);
  });

  it('refuses when the verifier mode is off', async () => {
    const { tool, drafts } = setup('off');
    const res = await tool.execute(GOOD, ctx('goal:g1:plan'));
    expect(res).toMatchObject({ ok: false, code: 'not_available' });
    expect(drafts).toHaveLength(0);
  });

  it('refuses an unknown goal and a goal that is not planning', async () => {
    expect(await setup().tool.execute(GOOD, ctx('goal:nope:plan'))).toMatchObject({
      ok: false,
      code: 'not_available',
    });
    expect(
      await setup('optional', 'running').tool.execute(GOOD, ctx('goal:g1:plan')),
    ).toMatchObject({ ok: false, code: 'not_available' });
  });

  it('invalid spec returns issues, no draft row', async () => {
    const { tool, drafts } = setup();
    const res = await tool.execute(
      { checks: [{ id: 'BAD ID', kind: 'command' }], rubric: [] },
      ctx('goal:g1:plan'),
    );
    expect(res).toMatchObject({ ok: false, code: 'input_invalid' });
    if (!res.ok) expect(res.error).toContain('checks[0]');
    expect(drafts).toHaveLength(0);
  });

  it('rejects non-array checks and non-string notes', async () => {
    const { tool, drafts } = setup();
    expect(await tool.execute({ checks: 'x', rubric: [] }, ctx('goal:g1:plan'))).toMatchObject({
      ok: false,
      code: 'input_invalid',
    });
    expect(await tool.execute({ ...GOOD, notes: 5 }, ctx('goal:g1:plan'))).toMatchObject({
      ok: false,
      code: 'input_invalid',
    });
    expect(drafts).toHaveLength(0);
  });

  it('valid spec saves rev 1 then rev 2', async () => {
    const { tool, drafts } = setup();
    const first = await tool.execute({ ...GOOD, notes: 'first' }, ctx('goal:g1:plan'));
    expect(first.ok).toBe(true);
    const second = await tool.execute(GOOD, ctx('goal:g1:plan'));
    expect(second.ok).toBe(true);
    expect(drafts.map((d) => d.rev)).toEqual([1, 2]);
    expect(drafts[0]).toMatchObject({ goalId: 'g1', draftedBy: 'agent', notes: 'first' });
    expect(drafts[1]?.notes).toBeNull();
    if (first.ok) {
      const body = JSON.parse(first.value);
      expect(body).toMatchObject({ rev: 1, tier: 'T0' });
      expect(Array.isArray(body.warnings)).toBe(true);
    }
  });

  it('draftSha256 = sha256(canonicalJson(spec))', async () => {
    const { tool, drafts } = setup();
    const res = await tool.execute(GOOD, ctx('goal:g1:plan'));
    const saved = drafts[0];
    expect(saved).toBeDefined();
    if (!saved) return;
    expect(saved.draftSha256).toBe(sha256Hex(canonicalJson(saved.spec)));
    if (res.ok) expect(JSON.parse(res.value).draftSha256).toBe(saved.draftSha256);
  });

  it('warns when no check is strong', async () => {
    const { tool } = setup();
    const res = await tool.execute(
      {
        checks: [{ id: 'weak', kind: 'command', description: 'runs', run: 'true' }],
        rubric: [],
      },
      ctx('goal:g1:plan'),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(JSON.parse(res.value).warnings.join(' ')).toMatch(/weak/i);
  });

  it('caps the input_invalid text: 20 issues, truncated paths, "more" count', async () => {
    const { tool, drafts } = setup();
    const env: Record<string, string> = {};
    for (let i = 0; i < 500; i++) env[`${'k'.repeat(1000)}${i}`] = 'x';
    const res = await tool.execute(
      {
        checks: [{ id: 'c', kind: 'command', description: 'd', run: 'true', env }],
        rubric: [],
      },
      ctx('goal:g1:plan'),
    );
    expect(res).toMatchObject({ ok: false, code: 'input_invalid' });
    if (!res.ok) {
      expect(res.error.length).toBeLessThan(6000);
      expect(res.error).toMatch(/\u2026\d+ more|\u2026 ?\d+ more/);
      expect(res.error.split('\n').length).toBeLessThanOrEqual(22);
    }
    expect(drafts).toHaveLength(0);
  });

  it('refuses allowPrivateNetwork on a mission goal (mission_private_network_use_grant), allows it elsewhere', async () => {
    const priv = {
      checks: [
        {
          id: 'h',
          kind: 'http',
          description: 'local app is up',
          method: 'GET',
          url: 'http://localhost:3000/',
          expectStatus: 200,
          allowPrivateNetwork: true,
        },
      ],
      rubric: [],
    };
    const mission = setup('optional', 'planning', false, false, 'mission:m1');
    const res = await mission.tool.execute(priv, ctx('goal:g1:plan'));
    expect(res).toMatchObject({ ok: false, code: 'input_invalid' });
    if (!res.ok) expect(res.error).toContain('mission_private_network_use_grant');
    expect(mission.drafts).toHaveLength(0);
    const plain = setup('optional', 'planning', false, false, 'cli');
    expect((await plain.tool.execute(priv, ctx('goal:g1:plan'))).ok).toBe(true);
  });

  it('refuses notes over the length cap', async () => {
    const { tool, drafts } = setup();
    const res = await tool.execute({ ...GOOD, notes: 'n'.repeat(301) }, ctx('goal:g1:plan'));
    expect(res).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(drafts).toHaveLength(0);
    expect((await tool.execute({ ...GOOD, notes: 'n'.repeat(300) }, ctx('goal:g1:plan'))).ok).toBe(
      true,
    );
  });

  it('refuses once the checks are locked (defence in depth)', async () => {
    const { tool, drafts } = setup('optional', 'planning', true);
    const res = await tool.execute(GOOD, ctx('goal:g1:plan'));
    expect(res).toMatchObject({ ok: false, code: 'not_available' });
    if (!res.ok) expect(res.error).toContain('checks already locked');
    expect(drafts).toHaveLength(0);
  });

  it('refuses when the creator supplied the checks, so their draft stays the latest', async () => {
    const { tool, drafts } = setup('optional', 'planning', false, true);
    const res = await tool.execute(GOOD, ctx('goal:g1:plan'));
    expect(res).toMatchObject({ ok: false, code: 'not_available' });
    if (!res.ok) expect(res.error).toContain('creator supplied the checks');
    expect(drafts).toHaveLength(0);
  });

  it('an agent draft does not stop a later agent draft', async () => {
    const { tool, drafts } = setup();
    expect((await tool.execute(GOOD, ctx('goal:g1:plan'))).ok).toBe(true);
    expect((await tool.execute(GOOD, ctx('goal:g1:plan'))).ok).toBe(true);
    expect(drafts).toHaveLength(2);
  });

  it('stores egress for an install test check (the signup-integration shape)', async () => {
    const { tool, drafts } = setup();
    const res = await tool.execute(
      {
        checks: [
          {
            id: 'signup-integration',
            kind: 'test',
            description: 'signup flow passes',
            run: 'corepack enable && pnpm install --frozen-lockfile && pnpm vitest run',
            lockFiles: ['src/signup.test.ts'],
            report: 'junit',
            network: 'egress',
          },
        ],
      },
      ctx('goal:g1:plan'),
    );
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.checks[0]).toMatchObject({ kind: 'test', network: 'egress' });
    if (res.ok) expect(JSON.parse(res.value).tier).toBe('T1');
  });

  it('upgrades an install test check that omitted network', async () => {
    const { tool, drafts } = setup();
    const res = await tool.execute(
      {
        checks: [
          {
            id: 'signup-integration',
            kind: 'test',
            description: 'signup flow passes',
            run: 'corepack enable && pnpm install --frozen-lockfile && pnpm vitest run',
            lockFiles: ['src/signup.test.ts'],
            report: 'junit',
          },
        ],
      },
      ctx('goal:g1:plan'),
    );
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.checks[0]).toMatchObject({ kind: 'test', network: 'egress' });
  });

  it('required mode: a rubric-only draft warns it cannot auto-complete', async () => {
    const { tool } = setup('required');
    const res = await tool.execute({ checks: [], rubric: GOOD.rubric }, ctx('goal:g1:plan'));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(JSON.parse(res.value).warnings.join(' ')).toContain(
        'cannot auto-complete without an executable check',
      );
    }
  });

  it('stores an install command with network egress, noted in the draft notes and the warnings', async () => {
    const { tool, drafts } = setup();
    const res = await tool.execute(
      {
        checks: [
          {
            id: 'signup-integration',
            kind: 'command',
            description: 'signup flow passes',
            run: 'corepack enable && pnpm install --frozen-lockfile && pnpm test',
            stdout: { op: 'contains', value: 'passed' },
          },
        ],
        notes: 'why these checks',
      },
      ctx('goal:g1:plan'),
    );
    expect(res.ok).toBe(true);
    const note = 'check signup-integration installs dependencies, so its network was set to egress';
    expect(drafts[0]?.spec.checks[0]).toMatchObject({ network: 'egress' });
    expect(drafts[0]?.notes).toBe(`why these checks\n${note}`);
    if (res.ok) {
      const out = JSON.parse(res.value);
      expect(out.tier).toBe('T1');
      expect(out.warnings).toContain(note);
    }
  });
});
