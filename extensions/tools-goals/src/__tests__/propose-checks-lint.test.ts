// `goal_propose_checks` runs the drafted-check lints (goal-verifier drafted-check-lint.ts) on every
// draft: a reporter-summary stdout matcher on an exit-0 check is dropped (live: "# fail 0" rejected
// correct code that node 24 reported as "ℹ fail 0"), and a bare install becomes the strict lockfile
// install when the workspace has the lockfile (live: `npm install` passed a lock file CI's `npm ci`
// rejected). Enforcer: createGoalProposeChecks in ../index.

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

function setup(goalText: string, existingFiles?: ProposeChecksDeps['existingFiles']) {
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
    get: (id: string) => (id === 'g1' ? { id, status: 'planning', goalText } : null),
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

const TAP_CHECK = {
  id: 'tests',
  kind: 'command',
  description: 'the strict build and the node tests pass',
  run: 'npm install && npm test',
  network: 'egress',
  stdout: { op: 'contains', value: '# fail 0' },
};

describe('goal_propose_checks lints the drafted checks', () => {
  it('drops a "# fail 0" stdout matcher on an exit-0 check and tells the approver', async () => {
    const { tool, drafts } = setup('Build the login page demo; its tests pass');
    const res = await tool.execute({ checks: [TAP_CHECK], rubric: [] }, ctx);
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.checks[0]).not.toHaveProperty('stdout');
    expect(drafts[0]?.notes).toMatch(/matched the test reporter's summary text \(# fail 0\)/);
    expect(res.ok && res.value).toMatch(/summary text/);
  });

  it('keeps the matcher when the goal itself asks for that output', async () => {
    const { tool, drafts } = setup('The TAP output must end with "# fail 0"');
    await tool.execute({ checks: [TAP_CHECK], rubric: [] }, ctx);
    expect(drafts[0]?.spec.checks[0]).toMatchObject({
      stdout: { op: 'contains', value: '# fail 0' },
    });
  });

  it('rewrites npm install to npm ci when the workspace has package-lock.json', async () => {
    const asked: string[][] = [];
    const existingFiles = async (_g: Goal, paths: readonly string[]) => {
      asked.push([...paths]);
      return new Set(paths.filter((p) => p === 'package-lock.json'));
    };
    const { tool, drafts } = setup('tests pass', existingFiles);
    const res = await tool.execute({ checks: [TAP_CHECK], rubric: [] }, ctx);
    expect(res.ok).toBe(true);
    expect(asked).toContainEqual(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);
    expect(drafts[0]?.spec.checks[0]).toMatchObject({ run: 'npm ci && npm test' });
    expect(drafts[0]?.notes).toMatch(/strict lockfile install/);
  });

  it('warns the planner when a junit test check never writes /out/junit.xml, and leaves its run alone', async () => {
    const { tool, drafts } = setup('tests pass');
    const run = 'npm ci && npm test -- --reporters=jest-junit';
    const res = await tool.execute(
      {
        checks: [
          {
            id: 'unit',
            kind: 'test',
            description: 'the unit tests pass',
            run,
            report: 'junit',
            network: 'egress',
          },
        ],
        rubric: [],
      },
      ctx,
    );
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.checks[0]).toMatchObject({ run });
    expect(res.ok && res.value).toContain('/out/junit.xml');
    expect(res.ok && res.value).toContain('JEST_JUNIT_OUTPUT_FILE');
  });

  // Live g_5fc84b9377b24b38: `--with-deps` asked for root in the non-root box, so the e2e tests never ran.
  it('drops --with-deps from playwright install and tells the planner', async () => {
    const { tool, drafts } = setup('e2e tests pass');
    const res = await tool.execute(
      {
        checks: [
          {
            id: 'e2e',
            kind: 'command',
            description: 'the e2e tests pass',
            run: 'npm ci && npx playwright install --with-deps chromium && npm run test:e2e',
            network: 'egress',
          },
        ],
        rubric: [],
      },
      ctx,
    );
    expect(res.ok).toBe(true);
    expect(drafts[0]?.spec.checks[0]).toMatchObject({
      run: 'npm ci && npx playwright install chromium && npm run test:e2e',
    });
    expect(drafts[0]?.notes).toMatch(/--with-deps/);
    expect(res.ok && res.value).toMatch(/no root/);
  });

  it('leaves npm install alone when there is no lockfile, or the workspace cannot be read', async () => {
    for (const existingFiles of [async () => new Set<string>(), async () => null]) {
      const { tool, drafts } = setup('tests pass', existingFiles);
      await tool.execute({ checks: [TAP_CHECK], rubric: [] }, ctx);
      expect(drafts[0]?.spec.checks[0]).toMatchObject({ run: 'npm install && npm test' });
    }
  });
});
