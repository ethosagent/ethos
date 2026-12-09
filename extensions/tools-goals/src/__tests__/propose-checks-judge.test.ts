// With no judge configured a rubric item can never be scored, so `goal_propose_checks` drops the rubric and the
// checks alone decide. Enforcer: createGoalProposeChecks in ../index (`judgeConfigured`).

import type {
  GoalCheckDraft,
  GoalStore,
  GoalVerificationStore,
  Tool,
  ToolContext,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createGoalTools, type ProposeChecksDeps } from '../index';

function setup(judgeConfigured?: () => boolean) {
  const drafts: GoalCheckDraft[] = [];
  const verification = {
    saveDraft: (input: Omit<GoalCheckDraft, 'rev' | 'createdAt'>): GoalCheckDraft => {
      const d: GoalCheckDraft = { ...input, rev: drafts.length + 1, createdAt: 1 };
      drafts.push(d);
      return d;
    },
    getLock: () => null,
    latestDraft: () => drafts[drafts.length - 1] ?? null,
  } as unknown as GoalVerificationStore;
  const goals = {
    get: (id: string) => (id === 'g1' ? { id, status: 'planning' } : null),
  } as unknown as GoalStore;
  const deps: ProposeChecksDeps = {
    verification,
    goals,
    mode: () => 'optional',
    configuredDrivers: new Set<string>(),
    ...(judgeConfigured ? { judgeConfigured } : {}),
  };
  const tool = createGoalTools(goals, undefined, undefined, deps).find(
    (t) => t.name === 'goal_propose_checks',
  ) as Tool<unknown>;
  return { tool, drafts };
}

const ctx = { sessionKey: 'goal:g1:plan', personalityId: 'eng' } as unknown as ToolContext;
const check = {
  id: 'smoke',
  kind: 'command',
  description: 'prints ok',
  run: 'echo ok',
  stdout: { op: 'contains', value: 'ok' },
};
const rubric = [{ id: 'r1', description: 'The change is readable', weight: 1, evidence: ['diff'] }];
const NOTE =
  'no judge model is configured, so the rubric items were dropped and the checks alone decide; configure a judge to assess them';

describe('goal_propose_checks without a judge', () => {
  it('an empty panel drops the rubric and adds the note to the draft and the warnings', async () => {
    const { tool, drafts } = setup(() => false);
    const res = await tool.execute({ checks: [check], rubric }, ctx);
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.rubric).toEqual([]);
    expect(drafts[0]?.spec.checks).toHaveLength(1);
    expect(drafts[0]?.notes).toContain(NOTE);
    if (res.ok) expect(JSON.parse(res.value).warnings).toContain(NOTE);
  });

  it('a configured panel keeps the rubric and adds no note', async () => {
    const { tool, drafts } = setup(() => true);
    const res = await tool.execute({ checks: [check], rubric }, ctx);
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.rubric).toHaveLength(1);
    if (res.ok) expect(JSON.parse(res.value).warnings.join(' ')).not.toContain('no judge model');
  });

  it('without the port the rubric is kept (the panel is unknowable)', async () => {
    const { tool, drafts } = setup();
    const res = await tool.execute({ checks: [check], rubric }, ctx);
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.rubric).toHaveLength(1);
  });

  it('a spec with no rubric is valid and no note is added when there was nothing to drop', async () => {
    const { tool, drafts } = setup(() => false);
    const res = await tool.execute({ checks: [check], rubric: [] }, ctx);
    expect(res.ok).toBe(true);
    expect(drafts[0]?.notes).toBeNull();
  });

  it('a rubric-only draft is kept: dropping it would leave nothing to decide the goal', async () => {
    const { tool, drafts } = setup(() => false);
    const res = await tool.execute({ checks: [], rubric }, ctx);
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.rubric).toHaveLength(1);
  });
});
