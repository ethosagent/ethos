// An attempt that ran no tool and never called goal_complete did no work. With approved checks it must
// not reach the verifier: one continuation nudge on the same session, then a failed attempt (`no_work`).
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, Goal } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { GoalRunner } from '../index';
import { NO_WORK_NUDGE } from '../no-work';
import type { GoalVerifierPort, GoalVerifyInput, GoalVerifyResult } from '../verifier-port';
import { converged, PAYLOAD, retry, waitFor } from './runner-verify-fixtures';

const textOnly: AgentEvent[] = [
  { type: 'text_delta', text: 'Waiting for approval.' },
  { type: 'done', text: 'Waiting for approval.', turnCount: 1 },
];
const withWork: AgentEvent[] = [
  { type: 'tool_start', toolCallId: 't1', toolName: 'goal_complete', args: { summary: 'did it' } },
  { type: 'tool_end', toolCallId: 't1', toolName: 'goal_complete', ok: true, durationMs: 1 },
  { type: 'done', text: 'done', turnCount: 1 },
];

describe('GoalRunner attempt that did no work', () => {
  let store: SQLiteGoalStore;
  let calls: Array<{ sessionKey: string; firstMessage: string; verifyCallsSoFar: number }>;
  let verifyCalls: GoalVerifyInput[];

  const port = (approved: string[]): GoalVerifierPort => ({
    needsApproval: () => ({ outcome: 'skip' }),
    autoLock: async () => false,
    approvedCheckDescriptions: () => approved,
    latestDraftRev: () => 0,
    captureBaseline: async () => {},
    verify: async (i) => {
      verifyCalls.push(i);
      return converged();
    },
  });

  const runner = (turns: AgentEvent[][], approved = ['build prints ok']) =>
    new GoalRunner({
      store,
      verifier: port(approved),
      verifierMode: 'optional',
      judgeCheck: async () => {
        throw new Error('the legacy judge must not run for a locked goal');
      },
      runAttempt: async function* (sessionKey, firstMessage): AsyncGenerator<AgentEvent> {
        calls.push({ sessionKey, firstMessage, verifyCallsSoFar: verifyCalls.length });
        for (const e of turns[Math.min(calls.length - 1, turns.length - 1)] ?? []) yield e;
      },
    });

  const lockedGoal = (maxAttempts: number): Goal => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 'Ship it',
      goalText: 'Do the thing',
      maxAttempts,
    });
    store.lockChecks({
      goalId: goal.id,
      payload: { ...PAYLOAD, goalId: goal.id },
      payloadSha256: 's',
      approvedBy: 'me',
      approvedVia: 'cli',
      tier: 'T0',
    });
    return goal;
  };

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    calls = [];
    verifyCalls = [];
  });

  it('nudges once on the same session and verifies only after the work', async () => {
    const goal = lockedGoal(3);
    const r = runner([textOnly, withWork]);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');

    expect(calls).toHaveLength(2);
    expect(calls[1]?.sessionKey).toBe(calls[0]?.sessionKey);
    expect(calls[1]?.firstMessage).toBe(NO_WORK_NUDGE);
    // The verifier saw nothing between the idle turn and the nudge.
    expect(calls[1]?.verifyCallsSoFar).toBe(0);
    expect(verifyCalls).toHaveLength(1);
  });

  it('still no work after the nudge: the attempt fails as no_work and the verifier never runs', async () => {
    const goal = lockedGoal(2);
    const r = runner([textOnly]);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'exhausted', 'exhausted');

    // Attempt 1 (turn + nudge), then the existing retry starts attempt 2 (turn + nudge).
    expect(calls.map((c) => c.sessionKey)).toEqual([
      `goal:${goal.id}:attempt-1`,
      `goal:${goal.id}:attempt-1`,
      `goal:${goal.id}:attempt-2`,
      `goal:${goal.id}:attempt-2`,
    ]);
    expect(verifyCalls).toHaveLength(0);
    const first = store.getAttempts(goal.id)[0]?.verdict;
    expect(first?.perCriterion.map((c) => c.id)).toEqual(['no_work']);
    expect(first?.score).toBe(0);
  });

  // A mission version's verify goal (`GoalRunnerConfig.verifyOnly`, wiring `MissionActBinding.verifyOnly`)
  // runs no attempt turn by design: no nudge, no `no_work`, and the verifier's verdict on the locked
  // checks alone decides, pass or fail.
  describe('a verifyOnly goal', () => {
    const verifyOnlyRunner = (verdict: GoalVerifyResult) =>
      new GoalRunner({
        store,
        verifier: {
          ...port(['build prints ok']),
          verify: async (i) => {
            verifyCalls.push(i);
            return verdict;
          },
        },
        verifierMode: 'optional',
        verifyOnly: (g) => g.title === 'Ship it',
        runAttempt: async function* (sessionKey, firstMessage): AsyncGenerator<AgentEvent> {
          calls.push({ sessionKey, firstMessage, verifyCallsSoFar: verifyCalls.length });
          for (const e of textOnly) yield e;
        },
      });

    it('a tool-less attempt goes straight to the verifier and completes when the checks pass', async () => {
      const goal = lockedGoal(1);
      await verifyOnlyRunner(converged()).startGoal(goal.id);
      await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.firstMessage).not.toBe(NO_WORK_NUDGE);
      expect(verifyCalls).toHaveLength(1);
    });

    it('fails on the checks themselves, not as no_work', async () => {
      const goal = lockedGoal(1);
      await verifyOnlyRunner(retry()).startGoal(goal.id);
      await waitFor(() => store.get(goal.id)?.status === 'exhausted', 'exhausted');
      expect(calls).toHaveLength(1);
      expect(verifyCalls).toHaveLength(1);
      const verdict = store.getAttempts(goal.id)[0]?.verdict;
      expect(verdict?.perCriterion.map((c) => c.id)).toEqual(retry().perCriterion.map((c) => c.id));
      expect(verdict?.flags).not.toContain('no_work');
    });
  });

  it('a goal with no approved checks keeps today behaviour: no nudge', async () => {
    const goal = lockedGoal(2);
    const r = runner([textOnly], []);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(calls).toHaveLength(1);
    expect(verifyCalls).toHaveLength(1);
  });
});
