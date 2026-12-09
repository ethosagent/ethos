// Why a verdict was rejected must reach `complete_rejected.gaps` and the exhausted `errorText`, even when
// no criterion carries a gap (a synthetic verdict that only sets `flags`, e.g. `workspace_not_committed`).
import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, Goal, Verdict } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { GoalRunner } from '../index';
import { exhaustedErrorText, rejectionGaps } from '../retry-context';
import type { GoalVerifierPort, GoalVerifyResult } from '../verifier-port';
import { PAYLOAD, waitFor } from './runner-verify-fixtures';

const flagOnly = (flags: string[]): GoalVerifyResult => ({
  score: 0,
  perCriterion: [],
  flags,
  decision: 'retry',
});

describe('rejectionGaps', () => {
  it('lists criterion gaps first, then readable text for flags no gap already explains', () => {
    const v = {
      score: 0,
      flags: ['workspace_not_committed', 'mystery_flag'],
      perCriterion: [{ id: 'a', pass: false, evidence: 'e', gap: 'a is wrong' }],
    } as Verdict;
    const gaps = rejectionGaps(v);
    expect(gaps[0]).toBe('a is wrong');
    expect(gaps.join('\n')).toContain('git add -A && git commit');
    expect(gaps.join('\n')).toContain('mystery_flag');
  });

  it('adds nothing for a verdict with neither gaps nor flags', () => {
    expect(rejectionGaps({ score: 0.5, perCriterion: [] })).toEqual([]);
  });

  it('exhaustedErrorText names the not-committed cause and is null for any other verdict', () => {
    expect(exhaustedErrorText(flagOnly(['workspace_not_committed']))).toContain('not committed');
    expect(exhaustedErrorText(flagOnly([]))).toBeNull();
  });
});

describe('GoalRunner with a verdict that only carries a flag', () => {
  let store: SQLiteGoalStore;
  let verifyImpl: () => GoalVerifyResult;

  const port = (): GoalVerifierPort => ({
    needsApproval: () => ({ outcome: 'skip' }),
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    latestDraftRev: () => 0,
    captureBaseline: async () => {},
    verify: async () => verifyImpl(),
  });
  const run = async (maxAttempts: number): Promise<Goal> => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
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
    const runner = new GoalRunner({
      store,
      hooks: new DefaultHookRegistry(),
      verifier: port(),
      verifierMode: 'optional',
      judgeCheck: async () => {
        throw new Error('the legacy judge must not run for a locked goal');
      },
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });
    await runner.startGoal(goal.id);
    return goal;
  };

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    verifyImpl = () => flagOnly(['workspace_not_committed']);
  });

  it('complete_rejected.gaps carries the not-committed reason, not an empty list', async () => {
    let n = 0;
    verifyImpl = () =>
      ++n === 1
        ? flagOnly(['workspace_not_committed'])
        : {
            score: 1,
            perCriterion: [],
            flags: [],
            decision: 'converged',
            verification: 'verified',
            level: 'verified',
          };
    const goal = await run(3);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    const rejected = store.getEvents(goal.id).find((e) => e.eventType === 'complete_rejected');
    expect(JSON.stringify(rejected?.payload.gaps)).toContain('git commit');
  });

  it('an exhausted goal keeps the not-committed reason in errorText', async () => {
    const goal = await run(1);
    await waitFor(() => store.get(goal.id)?.status === 'exhausted', 'exhausted');
    expect(store.get(goal.id)?.errorText).toContain('not committed');
  });
});
