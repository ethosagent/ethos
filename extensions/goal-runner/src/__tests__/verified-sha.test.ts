// The commit a goal was verified at (missions P6): the verifier's result carries `verifiedSha`
// (wiring adds it, mission-verified-sha.ts) and the runner stamps it with the level at the converged
// transition only. Enforcer: `verifiedStamp` (verifier-port.ts), used by GoalRunner.judgeLocked.
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, Goal } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { GoalRunner } from '../index';
import { type GoalVerifierPort, type GoalVerifyResult, verifiedStamp } from '../verifier-port';
import { converged, PAYLOAD, retry, waitFor } from './runner-verify-fixtures';

const SHA = 'b'.repeat(40);

describe('verifiedStamp', () => {
  it('keeps a well-formed sha only with the verified level', () => {
    expect(verifiedStamp('verified', SHA)).toEqual({
      verificationLevel: 'verified',
      verifiedSha: SHA,
    });
    expect(verifiedStamp('verified_host', SHA)).toEqual({ verificationLevel: 'verified_host' });
    expect(verifiedStamp(undefined, SHA)).toEqual({ verificationLevel: 'unverified' });
    expect(verifiedStamp('verified', undefined)).toEqual({ verificationLevel: 'verified' });
    expect(verifiedStamp('verified', 'HEAD')).toEqual({ verificationLevel: 'verified' });
  });
});

describe('GoalRunner: verified sha', () => {
  let store: SQLiteGoalStore;
  let verdict: GoalVerifyResult;

  const port = (): GoalVerifierPort => ({
    needsApproval: () => ({ outcome: 'skip' }),
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    latestDraftRev: () => 0,
    captureBaseline: async () => {},
    verify: async () => verdict,
  });

  const runner = () =>
    new GoalRunner({
      store,
      verifier: port(),
      verifierMode: 'optional',
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });

  const lockedGoal = (): Goal => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
      maxAttempts: 1,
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
    verdict = converged();
  });

  it('records the sha the verifier reported when the goal is verified', async () => {
    verdict = { ...converged(), verifiedSha: SHA };
    const goal = lockedGoal();
    await runner().startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(store.get(goal.id)).toMatchObject({ verificationLevel: 'verified', verifiedSha: SHA });
    // the sha is a goal column, not part of the stored attempt verdict
    expect(JSON.stringify(store.getAttempts(goal.id)[0]?.verdict)).not.toContain(SHA);
  });

  it('records nothing when the verifier reported none, or the result is host-verified', async () => {
    const goal = lockedGoal();
    await runner().startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(store.get(goal.id)?.verifiedSha).toBeNull();

    store = new SQLiteGoalStore(':memory:');
    verdict = { ...converged('verified_host'), verifiedSha: SHA };
    const host = lockedGoal();
    await runner().startGoal(host.id);
    await waitFor(() => store.get(host.id)?.status === 'completed', 'completed');
    expect(store.get(host.id)?.verifiedSha).toBeNull();
  });

  it('an exhausted goal records no sha', async () => {
    verdict = { ...retry(), verifiedSha: SHA };
    const goal = lockedGoal();
    await runner().startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'exhausted', 'exhausted');
    expect(store.get(goal.id)?.verifiedSha).toBeNull();
  });
});
