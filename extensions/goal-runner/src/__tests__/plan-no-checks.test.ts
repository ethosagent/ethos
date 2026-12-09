import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, Goal } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { GoalRunner } from '../index';
import { noChecksSummary, refusedLabel } from '../plan-refusals';
import { planningDirective } from '../prompts';
import type { GoalApprovalDecision, GoalVerifierPort } from '../verifier-port';
import { passJudge } from './helpers/judges';

// Live (mission auth-flow-local): the planner's `node -e`, `sh -c` and `$(…)` calls were refused by the unattended
// approval gate, it ended without proposing checks, and the goal recorded `plan_ready` with the seed's
// "These files were kept out of the repo" note as its summary. A planning turn that drafted no checks says so.

const REFUSED_NODE =
  "refused: this call needs a person's approval (inline interpreter eval (node -e)) and no one is watching this goal. The owner can grant it ahead of time with an approval rule.";
const REFUSED_SH =
  "refused: this call needs a person's approval (inline shell eval (sh -c)) and no one is watching this goal. The owner can grant it ahead of time with an approval rule.";
const REFUSED_SUBST =
  "refused: this command needs a person's approval (terminal requires explicit approval (command substitution)) and no one is watching this goal. Rewrite it without $(…) or backticks, or write files with the file-write tool.";

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function port(decision: GoalApprovalDecision, draftRev: number): GoalVerifierPort {
  return {
    needsApproval: () => decision,
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    latestDraftRev: () => draftRev,
    verify: async () => {
      throw new Error('not reached');
    },
    captureBaseline: async (_goal: Goal) => {},
  };
}

const refusedEnd = (id: string, error: string): AgentEvent => ({
  type: 'tool_end',
  toolCallId: id,
  toolName: 'terminal',
  ok: false,
  durationMs: 0,
  result: error,
  error,
});

async function planOnce(verifier: GoalVerifierPort) {
  const store = new SQLiteGoalStore(':memory:');
  const runner = new GoalRunner({
    store,
    hooks: new DefaultHookRegistry(),
    judgeCheck: passJudge,
    verifier,
    runPlan: async function* (): AsyncGenerator<AgentEvent> {
      yield {
        type: 'text_delta',
        text: 'These files were kept out of the repo (secrets and dependency folders): node_modules/\n',
      };
      yield refusedEnd('a', REFUSED_NODE);
      yield refusedEnd('b', REFUSED_SH);
      yield refusedEnd('c', REFUSED_SUBST);
      yield { type: 'done', text: '', turnCount: 1 };
    },
    runAttempt: async function* (): AsyncGenerator<AgentEvent> {
      yield { type: 'done', text: 'out', turnCount: 1 };
    },
  });
  const goal = store.create({
    userId: 'u',
    personalityId: 'p',
    origin: 'cli',
    title: 'Fix CI',
    goalText: 'Fix CI',
  });
  await runner.startGoal(goal.id);
  await waitFor(() => store.getEvents(goal.id).some((e) => e.eventType === 'plan_ready'), 'plan');
  await runner.whenIdle();
  return store.getEvents(goal.id).find((e) => e.eventType === 'plan_ready')?.payload;
}

describe('a planning turn that drafted no checks', () => {
  it('names each refused call by its short form', () => {
    expect(refusedLabel(REFUSED_NODE)).toBe('node -e');
    expect(refusedLabel(REFUSED_SH)).toBe('sh -c');
    expect(refusedLabel(REFUSED_SUBST)).toBe('$(…)');
    expect(refusedLabel('ENOENT: no such file')).toBeUndefined();
    expect(noChecksSummary(['node -e', 'sh -c', '$(…)'])).toBe(
      'Planning drafted no checks (3 commands refused: node -e, sh -c, $(…))',
    );
    expect(noChecksSummary([])).toBe('Planning drafted no checks');
  });

  it('records plan_ready as no checks with the refused commands, not the streamed seed note', async () => {
    const payload = await planOnce(port({ outcome: 'park' }, 0));
    expect(payload).toEqual({
      summary: 'Planning drafted no checks (3 commands refused: node -e, sh -c, $(…))',
      noChecks: true,
      refused: ['node -e', 'sh -c', '$(…)'],
    });
  });

  it('keeps the plan summary when checks were drafted', async () => {
    const payload = await planOnce(port({ outcome: 'park', tier: 'T1' }, 1));
    expect(payload?.noChecks).toBeUndefined();
    expect(String(payload?.summary)).toContain('These files were kept out of the repo');
  });
});

describe('planner guidance', () => {
  it('tells the planner it must propose checks and how to run commands unattended', () => {
    const text = planningDirective('required');
    expect(text).toContain('You MUST call `goal_propose_checks` before you end this turn');
    expect(text).toContain('inline interpreter eval (`node -e`, `python -c`), `sh -c`');
    expect(text).toContain('`$(…)` or backtick command substitution');
    expect(text).toContain(
      'Write a script file with the file-write tool and run it with a plain command',
    );
    // Mode off keeps its pre-drafting prompt byte for byte (drafting.test.ts).
    expect(planningDirective('off')).not.toContain('file-write tool');
    expect(planningDirective('off')).not.toContain('goal_propose_checks');
  });
});
