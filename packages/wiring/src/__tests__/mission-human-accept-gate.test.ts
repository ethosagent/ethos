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

  it('records whether the checks ran sandboxed (the goal exec was contained)', async () => {
    const loose = createMissionWorkspaces({
      materialize: async () => ({ ok: true, sha: SHA, dir: '/v/g1' }),
      contained: () => false,
    });
    expect(
      await withMissionWorkspace(verifier({ decision: 'review' }), ws).verify({ goal } as never),
    ).toMatchObject({ checkedSandboxed: true });
    expect(
      await withMissionWorkspace(verifier({ decision: 'review' }), loose).verify({
        goal,
      } as never),
    ).toMatchObject({ checkedSandboxed: false });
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
    const g = defaultVerificationOf(bare as never);
    expect(await g({ missionId: 'm7', goalId: caller().id, sha: SHA })).toBeNull();
  });
});

// A `mission:auto` accept lands only while YOLO holds at the merge, for a sandboxed attempt whose facts the
// gate REBUILDS from the stored attempt row (`autoAcceptedAt`, `landableAt`): no tamper flag, no weak spec,
// every check passing, no failed rubric item, score over the lock's threshold.
describe('defaultVerificationOf accepts a mission:auto accept only under the full rule', () => {
  const store = new SQLiteGoalStore(':memory:');
  let yolo = true;
  const gate = defaultVerificationOf(store, undefined, () => yolo);
  const check = (
    status: 'pass' | 'fail' | 'unverifiable',
    strength: 'strong' | 'weak' = 'strong',
  ) => ({
    id: `k${Math.random()}`,
    method: 'sandbox' as const,
    pass: status === 'pass',
    status,
    strength,
    evidence: '',
  });
  const rubric = (status: 'pass' | 'fail' | 'contested' | 'unverifiable') => ({
    id: `r${Math.random()}`,
    method: 'panel' as const,
    pass: status === 'pass',
    status,
    score: status === 'pass' ? 1 : undefined,
    evidence: '',
  });
  const GOOD = [check('pass'), rubric('contested')];

  const accepted = (
    o: {
      criteria?: ReturnType<typeof check | typeof rubric>[];
      flags?: string[];
      score?: number;
      sandboxed?: boolean | null;
      by?: string;
      via?: 'mission_yolo' | 'cli' | 'web';
      reason?: string;
      reviewAttempt?: number;
      mission?: string;
    } = {},
  ) => {
    const mission = o.mission ?? `a${Math.random().toString(36).slice(2)}`;
    const g = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: `mission:${mission}`,
      title: 't',
      goalText: 'g',
      acceptanceCriteria: { checks: [], rubric: [], threshold: 0.8 },
    });
    store.saveAttempt({
      goalId: g.id,
      n: 1,
      sessionKey: 's',
      outputMd: 'out',
      artifacts: null,
      verdict: { score: o.score ?? 1, perCriterion: o.criteria ?? GOOD, flags: o.flags ?? [] },
      strategyUsed: 'first',
      costUsd: 0,
      traceId: null,
      startedAt: 1,
      completedAt: 2,
    });
    store.updateStatus(g.id, 'completed', { verificationLevel: 'human', verifiedSha: SHA });
    store.appendEvent(g.id, 'verify_done', {
      attemptN: 1,
      decision: 'review',
      sha: SHA,
      ...(o.sandboxed === null ? {} : { sandboxed: o.sandboxed ?? true }),
      ...(o.reason === undefined ? {} : { reason: o.reason }),
    });
    store.recordReview(g.id, o.reviewAttempt ?? 1, {
      kind: 'accept',
      note: '',
      decidedBy: o.by ?? 'mission:auto',
      via: (o.via ?? 'mission_yolo') as never,
    });
    const caller = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: `mission:${mission}`,
      title: 'c',
      goalText: 'g',
    });
    return () => gate({ missionId: mission, goalId: caller.id, sha: SHA });
  };

  it('lands under YOLO for a sandboxed attempt with no tamper flag and only a rubric item unsettled', async () => {
    yolo = true;
    expect(await accepted()()).toEqual({ level: 'verified', sha: SHA });
  });

  // Owner decision 1 (plan A2): `yoloReviewPolicy` accepts these (`accept_deps`, `accept_runner_config`), so the gate
  // lands them too; a tamper flag above never lands.
  it.each([
    ['a deps_changed flag', ['deps_changed']],
    ['a runner_config_changed flag', ['runner_config_changed']],
  ])('%s lands under YOLO', async (_n, flags) => {
    yolo = true;
    expect(await accepted({ flags } as never)()).toEqual({ level: 'verified', sha: SHA });
  });

  it('refuses when YOLO was turned off before the merge', async () => {
    const ask = accepted();
    yolo = false;
    expect(await ask()).toBeNull();
    yolo = true;
    expect(await ask()).toEqual({ level: 'verified', sha: SHA });
  });

  it.each([
    ['a mission:auto row with via cli', { via: 'cli' as const }],
    ['a mission:auto row with via web', { via: 'web' as const }],
    ['another mission:* actor', { by: 'mission:other' }],
    ['sandboxed false', { sandboxed: false }],
    ['sandboxed missing', { sandboxed: null }],
    ['an accept of another attempt', { reviewAttempt: 2 }],
    ['a test_infra_changed flag', { flags: ['test_infra_changed'] }],
    ['a lock_violation flag', { flags: ['lock_violation'] }],
    ['a weak_spec flag', { flags: ['weak_spec'] }],
    ['a locked_tests_unseen flag', { flags: ['locked_tests_unseen'] }],
    ['no strong check', { criteria: [check('pass', 'weak')] }],
    ['a failed check', { criteria: [check('pass'), check('fail')] }],
    ['an unverifiable check', { criteria: [check('pass'), check('unverifiable')] }],
    ['no check at all', { criteria: [rubric('pass')] }],
    ['a failed rubric item', { criteria: [check('pass'), rubric('fail')] }],
    ['a missing outcome', { reason: 'missing outcome r2' }],
    ['a score under the lock threshold', { score: 0.5 }],
  ])('%s is refused', async (_n, o) => {
    yolo = true;
    expect(await accepted(o as never)()).toBeNull();
  });
});
