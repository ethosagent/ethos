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

function setup(mode: GoalVerifierMode = 'optional', status = 'planning') {
  const drafts: GoalCheckDraft[] = [];
  const saveDraft = (input: Omit<GoalCheckDraft, 'rev' | 'createdAt'>): GoalCheckDraft => {
    const d: GoalCheckDraft = { ...input, rev: drafts.length + 1, createdAt: 1 };
    drafts.push(d);
    return d;
  };
  const verification = { saveDraft } as unknown as GoalVerificationStore;
  const goals = {
    get: (id: string) => (id === 'g1' ? { id, status } : null),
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
});
