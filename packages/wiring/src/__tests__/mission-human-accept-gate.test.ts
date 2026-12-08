// G-MSN-VERIFY: a commit also lands when a PERSON (web or CLI, never `mission:*`) accepted the review of the
// attempt whose checks were materialized at that commit. Enforcers: `withMissionWorkspace` (records
// `checkedSha` for every decision) and `defaultVerificationOf` (the `human` + verifiedSha + person accept row
// + `verify_done.sha` of the same attempt rule).
import type { GoalVerifierPort } from '@ethosagent/goal-runner';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { Goal } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  createMissionWorkspaces,
  defaultVerificationOf,
  withMissionWorkspace,
} from '../mission-verified-sha';

const SHA = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);

describe('withMissionWorkspace records the checked commit for every decision', () => {
  const goal = { id: 'g1', personalityId: 'p' } as Goal;
  const verifier = (result: Record<string, unknown>) =>
    ({ verify: async () => result }) as never as GoalVerifierPort;
  const ws = createMissionWorkspaces({
    materialize: async () => ({ ok: true, sha: SHA, dir: '/v/g1' }),
    contained: () => true,
  });

  it.each(['retry', 'review', 'converged'])('%s carries checkedSha', async (decision) => {
    const r = await withMissionWorkspace(verifier({ decision }), ws).verify({ goal } as never);
    expect(r).toMatchObject({ decision, checkedSha: SHA });
    expect(r).not.toHaveProperty('verifiedSha');
  });

  it('a goal with no workspace records no checkedSha', async () => {
    const none = createMissionWorkspaces({ materialize: async () => null, contained: () => true });
    const r = await withMissionWorkspace(verifier({ decision: 'review' }), none).verify({
      goal,
    } as never);
    expect(r).not.toHaveProperty('checkedSha');
  });
});

describe('defaultVerificationOf accepts a person-accepted attempt', () => {
  const store = new SQLiteGoalStore(':memory:');
  const gate = defaultVerificationOf(store);
  const accepted = (o: {
    by?: string;
    verifyDoneSha?: string | null;
    verifyDoneAttempt?: number;
    reviewAttempt?: number;
    kind?: 'accept' | 'reject';
    level?: 'human' | 'verified_host';
    sha?: string | null;
    mission?: string;
  }) => {
    const g = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: `mission:${o.mission ?? 'm'}`,
      title: 't',
      goalText: 'g',
    });
    store.updateStatus(g.id, 'completed', {
      verificationLevel: o.level ?? 'human',
      ...(o.sha === null ? {} : { verifiedSha: o.sha ?? SHA }),
    });
    if (o.verifyDoneSha !== null) {
      store.appendEvent(g.id, 'verify_done', {
        attemptN: o.verifyDoneAttempt ?? 1,
        decision: 'review',
        sha: o.verifyDoneSha ?? SHA,
      });
    }
    store.recordReview(g.id, o.reviewAttempt ?? 1, {
      kind: o.kind ?? 'accept',
      note: '',
      decidedBy: o.by ?? 'alice',
      via: 'web',
    });
    return g;
  };
  const caller = () =>
    store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'mission:m',
      title: 'c',
      goalText: 'g',
    });
  const ask = (sha = SHA, missionId = 'm') => gate({ missionId, goalId: caller().id, sha });

  it('a person accept for the attempt that was checked at the sha is verified there', async () => {
    accepted({});
    expect(await ask()).toEqual({ level: 'verified', sha: SHA });
  });

  it.each([
    ['the mission itself', { by: 'mission:auto' }],
    ['a reject', { kind: 'reject' as const }],
    ['no verify_done sha', { verifyDoneSha: null }],
    ['a sha checked at another commit', { verifyDoneSha: OTHER }],
    ['a verify_done of another attempt', { verifyDoneAttempt: 2 }],
    ['an accept of another attempt', { reviewAttempt: 2 }],
    ['no stamped sha', { sha: null }],
    ['a verified_host level', { level: 'verified_host' as const }],
  ])('%s is not verified', async (_n, o) => {
    const mission = `x${Math.random().toString(36).slice(2)}`;
    accepted({ ...o, mission });
    const caller2 = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: `mission:${mission}`,
      title: 'c',
      goalText: 'g',
    });
    expect(await gate({ missionId: mission, goalId: caller2.id, sha: SHA })).toBeNull();
  });

  it('another mission is not verified', async () => {
    accepted({ mission: 'm9' });
    expect(await ask(SHA, 'm8')).toBeNull();
  });

  it('a store that cannot list reviews or events fails closed', async () => {
    accepted({ mission: 'm7' });
    const bare = {
      get: (id: string) => store.get(id),
      list: (o?: Parameters<typeof store.list>[0]) => store.list(o),
    };
    const g = defaultVerificationOf(bare);
    expect(await g({ missionId: 'm7', goalId: caller().id, sha: SHA })).toBeNull();
  });
});
