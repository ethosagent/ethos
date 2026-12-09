import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { GoalRunner, type GoalRunnerConfig } from '../index';
import { passJudge } from './helpers/judges';

// Literal snapshot of the planning prompt as it was before verifier drafting
// existed. Deliberately NOT imported from the source: "mode off" must stay
// byte-equal to this text.
const PLANNING_DIRECTIVE_BEFORE =
  'You are in the PLANNING phase of an autonomous goal run. Nothing has been ' +
  'executed yet. Investigate as much as you need using your read-only tools ' +
  '(reading files, searching, web lookups) — but do NOT make any changes: this ' +
  'phase is planning only. Produce a concise, actionable PLAN in markdown with ' +
  'numbered steps toward the goal, the key assumptions you are making, and the ' +
  'main risks. Output only the plan.' +
  // Continuity guidance for every goal (mission items continue earlier work), pinned literally.
  '\n\nThe first plan step is always: inspect the existing repository and verify that what is already ' +
  'there builds and runs, before changing anything. Never plan to recreate work the repository ' +
  'already has. When the goal text contains numbered steps (Step 1, Step 2, ...), the plan follows ' +
  'them in order and keeps them prescriptive, adding only what is missing (exact commands, files).';
const AUTONOMY_BEFORE =
  'This is an autonomous goal run with no interactive user available. Do NOT ask ' +
  'questions or request clarification. Make reasonable assumptions, decide, and ' +
  'proceed. If information is missing, pick a sensible default and state the ' +
  'assumption in your output.';
const NO_CRITERIA_BEFORE =
  'This goal has no explicit acceptance criteria. Include a "## Success ' +
  'criteria" section describing, in plain markdown, how you will judge that ' +
  'the goal is complete.';

const FIRST_MESSAGE_BEFORE = `Goal: Do the thing\n\n${PLANNING_DIRECTIVE_BEFORE}\n\n${NO_CRITERIA_BEFORE}`;
const PREPEND_BEFORE = `Goal: Do the thing\n\n${PLANNING_DIRECTIVE_BEFORE}\n\n${AUTONOMY_BEFORE}`;

async function waitDone(store: SQLiteGoalStore, id: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (store.get(id)?.status === 'completed') return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('goal did not complete');
}

describe('GoalRunner planning prompt and verifier drafting', () => {
  let store: SQLiteGoalStore;

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });

  async function planPrompts(
    verifierMode?: GoalRunnerConfig['verifierMode'],
  ): Promise<{ firstMessage: string; prependSystem: string }> {
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
    });
    const hooks = new DefaultHookRegistry();
    let firstMessage = '';
    let prependSystem = '';
    const runner = new GoalRunner({
      store,
      hooks,
      judgeCheck: passJudge,
      ...(verifierMode !== undefined ? { verifierMode } : {}),
      runPlan: async function* (sk: string, message: string): AsyncGenerator<AgentEvent> {
        firstMessage = message;
        const built = await hooks.fireModifying('before_prompt_build', {
          sessionId: sk,
          personalityId: 'tester',
          platform: 'cli',
        } as never);
        prependSystem = String((built as { prependSystem?: string }).prependSystem ?? '');
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });
    await runner.startGoal(goal.id);
    await waitDone(store, goal.id);
    return { firstMessage, prependSystem };
  }

  it('mode off: planning prompt unchanged', async () => {
    for (const mode of [undefined, 'off' as const]) {
      const { firstMessage, prependSystem } = await planPrompts(mode);
      expect(firstMessage).toBe(FIRST_MESSAGE_BEFORE);
      expect(prependSystem).toBe(PREPEND_BEFORE);
    }
  });

  it('mode optional: planning prompt carries the drafting paragraph', async () => {
    const { firstMessage, prependSystem } = await planPrompts('optional');
    expect(firstMessage).toContain('goal_propose_checks');
    expect(prependSystem).toContain('goal_propose_checks');
    expect(firstMessage).toContain('FAIL now and PASS when the goal is done');
    // Checks run on a fresh checkout: an install check needs egress or it can never pass offline.
    expect(firstMessage).toContain('FRESH checkout with no installed dependencies');
    expect(firstMessage).toContain('npm ci');
    expect(firstMessage).toContain('network: egress');
    // The base text is kept; the paragraph is only appended after it.
    expect(firstMessage.startsWith(`Goal: Do the thing\n\n${PLANNING_DIRECTIVE_BEFORE}\n\n`)).toBe(
      true,
    );
  });

  it('every mode: the plan prompt says verify-existing-first and follow the numbered steps', async () => {
    for (const mode of [undefined, 'off' as const, 'required' as const]) {
      const { firstMessage, prependSystem } = await planPrompts(mode);
      for (const text of [firstMessage, prependSystem]) {
        expect(text).toContain('inspect the existing repository and verify');
        expect(text).toContain('builds and runs, before changing anything');
        expect(text).toContain('Never plan to recreate work the repository already has');
        expect(text).toContain('follows them in order and keeps them prescriptive');
      }
    }
  });

  it('mode required: planning prompt carries the drafting paragraph', async () => {
    const { prependSystem } = await planPrompts('required');
    expect(prependSystem).toContain('goal_propose_checks');
  });
});
