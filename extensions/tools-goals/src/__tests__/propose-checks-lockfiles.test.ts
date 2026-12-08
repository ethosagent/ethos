// `goal_propose_checks` locks only files that exist in the goal's workspace at draft time (a file the goal
// will create cannot be read when the checks are approved, so the lock could never be built).
// Enforcer: createGoalProposeChecks in ../index (`dropMissingLockFiles`).

import type {
  Goal,
  GoalCheckDraft,
  GoalStore,
  GoalVerificationStore,
  Tool,
  ToolContext,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createGoalTools, type ProposeChecksDeps } from '../index';

function setup(existingFiles?: ProposeChecksDeps['existingFiles']) {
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
    ...(existingFiles ? { existingFiles } : {}),
  };
  const tool = createGoalTools(goals, undefined, undefined, deps).find(
    (t) => t.name === 'goal_propose_checks',
  ) as Tool<unknown>;
  return { tool, drafts };
}

const ctx = { sessionKey: 'goal:g1:plan', personalityId: 'eng' } as unknown as ToolContext;

const testCheck = (lockFiles: string[]) => ({
  id: 'e2e-suite',
  kind: 'test',
  description: 'the suite passes',
  run: 'npm test',
  lockFiles,
  report: 'exit_code',
});

const commandCheck = (lockFiles: string[]) => ({
  id: 'smoke',
  kind: 'command',
  description: 'prints ok',
  run: 'echo ok',
  lockFiles,
  stdout: { op: 'contains', value: 'ok' },
});

const existing =
  (...present: string[]): NonNullable<ProposeChecksDeps['existingFiles']> =>
  async (_goal: Goal, paths) =>
    new Set(paths.filter((p) => present.includes(p)));

describe('goal_propose_checks lockFiles', () => {
  it('drops a lockFile that does not exist yet and says so in the result and the draft notes', async () => {
    const { tool, drafts } = setup(existing('src/a.test.ts'));
    const res = await tool.execute(
      { checks: [testCheck(['src/a.test.ts', 'package-lock.json'])] },
      ctx,
    );
    expect(res.ok).toBe(true);
    const note =
      'check e2e-suite listed package-lock.json in lockFiles, but it does not exist yet, so it is not locked; only files that exist now can be locked';
    expect(drafts[0]?.spec.checks[0]).toMatchObject({ lockFiles: ['src/a.test.ts'] });
    expect(drafts[0]?.notes).toContain(note);
    if (res.ok) expect(JSON.parse(res.value).warnings).toContain(note);
  });

  it('keeps an existing lockFile and adds no note', async () => {
    const { tool, drafts } = setup(existing('src/a.test.ts'));
    const res = await tool.execute({ checks: [testCheck(['src/a.test.ts'])] }, ctx);
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.checks[0]).toMatchObject({ lockFiles: ['src/a.test.ts'] });
    expect(drafts[0]?.notes).toBeNull();
    if (res.ok) expect(JSON.parse(res.value).warnings.join(' ')).not.toContain('does not exist');
  });

  it('a command check that locks only a missing file is kept, with no lockFiles', async () => {
    const { tool, drafts } = setup(existing());
    const res = await tool.execute({ checks: [commandCheck(['fixtures/new.json'])] }, ctx);
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.checks[0]).toMatchObject({ id: 'smoke' });
    expect(drafts[0]?.spec.checks[0]).not.toHaveProperty('lockFiles', ['fixtures/new.json']);
  });

  it('a test check whose every lockFile is missing is refused, naming the file and the rule', async () => {
    const { tool, drafts } = setup(existing());
    const res = await tool.execute({ checks: [testCheck(['package-lock.json'])] }, ctx);
    expect(res).toMatchObject({ ok: false, code: 'input_invalid' });
    if (!res.ok) {
      expect(res.error).toContain('package-lock.json');
      expect(res.error).toContain('only files that exist now can be locked');
    }
    expect(drafts).toHaveLength(0);
  });

  it('leaves lockFiles unchanged when the workspace cannot be read (null or a throw)', async () => {
    for (const port of [
      async () => null,
      async () => {
        throw new Error('no sandbox');
      },
    ]) {
      const { tool, drafts } = setup(port);
      const res = await tool.execute({ checks: [testCheck(['package-lock.json'])] }, ctx);
      expect(res.ok).toBe(true);
      expect(drafts[0]?.spec.checks[0]).toMatchObject({ lockFiles: ['package-lock.json'] });
    }
  });

  it('without the port the checks are stored as given', async () => {
    const { tool, drafts } = setup();
    const res = await tool.execute({ checks: [testCheck(['package-lock.json'])] }, ctx);
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.checks[0]).toMatchObject({ lockFiles: ['package-lock.json'] });
  });
});
