// P4: the tick lands what the verifier verified: push the coder's branch, then merge it through the
// composed git_merge gate. Enforcer: `MissionLander.landVerified` (level 2+ only, skips what is on
// the default branch, pushes before merging, one block event per goal and code, silent on CI
// pending); the merge gates themselves are git_merge's (`tools-missions` merge.ts).

import { describe, expect, it } from 'vitest';
import { type LandPort, MissionLander } from '../act/land';
import type { MissionAudit } from '../tell/audit';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

interface Item {
  id: string;
  state: string;
  goalId: string | null;
  rank: number;
  versionId?: string;
  sourceKind?: string;
}

function rig(
  items: Item[],
  o: {
    level?: number;
    landed?: string[];
    remote?: string | undefined;
    calls?: Record<string, { ok: true } | { ok: false; code: string; detail?: string }>;
    goals?: Record<
      string,
      { verificationLevel: string; verifiedSha: string | null; status?: string }
    >;
    /** Present: the port answers `branchTip` from it (branch name to the sha it points at; absent branch: ''). */
    tips?: Record<string, string>;
    /** Present: the port answers `yoloOf` with it; absent: the port cannot tell. */
    yolo?: boolean;
  } = {},
) {
  const log: string[] = [];
  const events: Array<{ kind: string; refId: string; payload: Record<string, unknown> }> = [];
  const port: LandPort = {
    remoteOf: async () => ('remote' in o ? o.remote : '/srv/app.git'),
    onDefault: async (_m, _r, sha) => (o.landed ?? []).includes(sha),
    call: async (_m, goalId, tool, args) => {
      log.push(`${tool}:${goalId}:${JSON.stringify(args)}`);
      return o.calls?.[tool] ?? { ok: true };
    },
    ...(o.tips === undefined
      ? {}
      : { branchTip: async (_m: string, _r: string, branch: string) => o.tips?.[branch] ?? '' }),
    ...(o.yolo === undefined ? {} : { yoloOf: async () => o.yolo as boolean }),
  };
  const lander = new MissionLander({
    view: {
      getMission: () => ({ id: 'm1', level: o.level ?? 2 }) as never,
      listBacklog: () => items.map((i) => ({ sourceKind: 'plan', versionId: 'v0', ...i })) as never,
      hasEvent: (_m, kind, refId) => events.some((e) => e.kind === kind && e.refId === refId),
    },
    goals: {
      get: (id) =>
        (o.goals ?? {
          g1: { verificationLevel: 'verified', verifiedSha: SHA_A },
          g2: { verificationLevel: 'verified', verifiedSha: SHA_B },
        })[id] as never,
    },
    audit: {
      append: (e: { kind: string; refId: string; payload: Record<string, unknown> }) => {
        events.push(e);
        return {} as never;
      },
    } as unknown as Pick<MissionAudit, 'append'>,
    port,
  });
  return {
    lander,
    log,
    events,
    land: () => lander.landVerified({ id: 'm1', level: o.level ?? 2 } as never),
  };
}

const done = (id: string, goalId: string, rank = 1): Item => ({ id, state: 'done', goalId, rank });

describe('MissionLander.landVerified', () => {
  // A checked commit lands without its box: the lander names mission/<goalId> and goal.verifiedSha, and
  // asks no box for a branch (the port has no `branchOf`; the tools read host staging).
  it('pushes the verified sha as mission/<goalId>, then merges it, in that order, needing no box', async () => {
    const r = rig([done('p1', 'g1')]);
    await r.land();
    const args = `{"remote":"/srv/app.git","branch":"mission/g1","sha":"${SHA_A}"}`;
    expect(r.log).toEqual([`git_push:g1:${args}`, `git_merge:g1:${args}`]);
  });

  // Review finding 3: the coder may push `mission/<goalId>` itself mid-work, at a commit that is not the checked
  // one, and `git_push` would refuse `branch_exists` every tick for ever. Enforcer: `MissionLander.#land`
  // (`branchTip`); `git_merge` keeps its own `verified_sha_mismatch` refusal.
  describe('a mission/<goalId> branch that already exists on the remote', () => {
    const alt = `mission/g1-${SHA_A.slice(0, 12)}`;
    const args = (branch: string) =>
      `{"remote":"/srv/app.git","branch":"${branch}","sha":"${SHA_A}"}`;

    it('at the checked sha is already pushed: only the merge runs', async () => {
      const r = rig([done('p1', 'g1')], { tips: { 'mission/g1': SHA_A } });
      await r.land();
      expect(r.log).toEqual([`git_merge:g1:${args('mission/g1')}`]);
    });

    it('at another sha: the checked commit is pushed as mission/<goalId>-<12 of sha> and that branch is merged', async () => {
      const r = rig([done('p1', 'g1')], { tips: { 'mission/g1': SHA_B } });
      await r.land();
      expect(r.log).toEqual([`git_push:g1:${args(alt)}`, `git_merge:g1:${args(alt)}`]);
    });

    it('whose suffixed twin already holds the checked sha: only the merge of the twin runs', async () => {
      const r = rig([done('p1', 'g1')], { tips: { 'mission/g1': SHA_B, [alt]: SHA_A } });
      await r.land();
      expect(r.log).toEqual([`git_merge:g1:${args(alt)}`]);
    });

    it('with both names taken by other commits is a land stall with the fix, shown every tick', async () => {
      const r = rig([done('p1', 'g1')], { tips: { 'mission/g1': SHA_B, [alt]: SHA_B } });
      const out = await r.land();
      expect(r.log).toEqual([]);
      expect(out.blocked).toEqual({ goalId: 'g1', code: 'branch_exists' });
      expect(r.events[0]).toMatchObject({ refId: 'land:g1:branch_exists' });
      expect(String(r.events[0]?.payload.reason)).toContain('delete the branch `mission/g1`');
    });

    it('a push that still answers branch_exists (a race) is the same stall, not a silent failure', async () => {
      const r = rig([done('p1', 'g1')], {
        calls: { git_push: { ok: false, code: 'branch_exists' } },
      });
      const out = await r.land();
      expect(out.blocked).toEqual({ goalId: 'g1', code: 'branch_exists' });
    });
  });

  it('does nothing below level 2', async () => {
    const r = rig([done('p1', 'g1')], { level: 1 });
    await r.land();
    expect(r.log).toEqual([]);
  });

  it('skips a commit that is already on the default branch', async () => {
    const r = rig([done('p1', 'g1')], { landed: [SHA_A] });
    await r.land();
    expect(r.log).toEqual([]);
  });

  it('skips a goal that is not verified or has no sha, and an item that is not done', async () => {
    const r = rig([done('p1', 'g1'), { id: 'p2', state: 'in_goal', goalId: 'g2', rank: 2 }], {
      goals: { g1: { verificationLevel: 'verified_host', verifiedSha: SHA_A } } as never,
    });
    await r.land();
    expect(r.log).toEqual([]);
  });

  it('lands one goal per tick, in rank order', async () => {
    const r = rig([done('p2', 'g2', 2), done('p1', 'g1', 1)]);
    await r.land();
    expect(r.log.map((l) => l.split(':')[1])).toEqual(['g1', 'g1']);
  });

  it('a push that fails stops the merge and records one block event per code', async () => {
    const r = rig([done('p1', 'g1')], {
      calls: { git_push: { ok: false, code: 'branch_exists' } },
    });
    await r.land();
    await r.land();
    expect(r.log.filter((l) => l.startsWith('git_merge'))).toEqual([]);
    expect(r.events.filter((e) => e.kind === 'fyi')).toHaveLength(1);
    expect(r.events[0]?.payload).toMatchObject({
      code: 'land_blocked',
      reason_code: 'branch_exists',
    });
  });

  it.each(['pending', 'none', undefined])(
    'a merge refused while CI is %s writes nothing, is not a failure, and is retried',
    async (detail) => {
      const r = rig([done('p1', 'g1')], {
        calls: {
          git_merge: { ok: false, code: 'ci_not_green', ...(detail ? { detail } : {}) },
        },
      });
      expect(await r.land()).toEqual({ ciNotGreen: false });
      await r.land();
      expect(r.events).toEqual([]);
      expect(r.log.filter((l) => l.startsWith('git_merge'))).toHaveLength(2);
    },
  );

  it('a merge refused because CI is red writes one land_blocked fyi and counts as a CI failure (review 3, L1)', async () => {
    const r = rig([done('p1', 'g1')], {
      calls: { git_merge: { ok: false, code: 'ci_not_green', detail: 'red' } },
    });
    expect(await r.land()).toEqual({ ciNotGreen: true });
    expect(await r.land()).toEqual({ ciNotGreen: true });
    expect(r.events.filter((e) => e.kind === 'fyi')).toHaveLength(1);
    expect(r.events[0]?.payload).toMatchObject({ code: 'land_blocked', reason_code: 'ci_red' });
  });

  it('stops at the first done item that has not landed, so a later item never merges ahead of it (review 3, L2)', async () => {
    const r = rig([done('p1', 'g1', 1), done('p2', 'g2', 2)], {
      goals: {
        g1: { verificationLevel: 'unverified', verifiedSha: null },
        g2: { verificationLevel: 'verified', verifiedSha: SHA_B },
      },
    });
    await r.land();
    expect(r.log).toEqual([]);
  });

  it('lands a goal a person accepted in review (human with a commit)', async () => {
    const r = rig([done('p1', 'g1')], {
      goals: { g1: { verificationLevel: 'human', verifiedSha: SHA_A } },
    });
    await r.land();
    expect(r.log.map((l) => l.split(':')[0])).toEqual(['git_push', 'git_merge']);
  });

  // The silent stall of the live mission: an accept with no checked commit held every later item for ever.
  const none = { verifiedSha: null };
  it.each([
    ['accepted, no commit', { verificationLevel: 'human', ...none }, /accepted/],
    ['not verified', { verificationLevel: 'unverified', ...none }, /checked, verified/],
    ['verified, no sha', { verificationLevel: 'verified', ...none }, /checked, verified/],
  ])('a done item that cannot land (%s): ONE fyi with the fix', async (_n, goal, say) => {
    const r = rig([done('p1', 'g1', 1), done('p2', 'g2', 2)], {
      goals: { g1: goal, g2: { verificationLevel: 'verified', verifiedSha: SHA_B } },
    });
    await r.land();
    await r.land();
    expect(r.log).toEqual([]);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ kind: 'fyi', refId: 'land:g1:no_checked_commit' });
    expect(r.events[0]?.payload).toMatchObject({
      code: 'land_blocked',
      reason_code: 'no_checked_commit',
      goal_id: 'g1',
    });
    expect(String(r.events[0]?.payload.reason)).toMatch(say);
    // `retryFailedItem` refuses a done item, so "retry the item" would be a fix the owner cannot do.
    expect(String(r.events[0]?.payload.reason)).not.toContain('retry the item');
  });

  it('a goal still in review blocks as needs_person_accept, with the accept command', async () => {
    const r = rig([done('p1', 'g1')], {
      goals: { g1: { verificationLevel: 'unverified', verifiedSha: null, status: 'needs_review' } },
    });
    await r.land();
    expect(r.log).toEqual([]);
    expect(r.events[0]).toMatchObject({ refId: 'land:g1:needs_person_accept' });
    expect(r.events[0]?.payload).toMatchObject({
      code: 'land_blocked',
      reason_code: 'needs_person_accept',
    });
    const reason = String(r.events[0]?.payload.reason);
    expect(reason).toContain('Goals page');
    expect(reason).toContain('ethos goals review g1 accept');
    expect(reason).not.toContain('retry the item');
  });

  it('a merge the gate refused with YOLO off blocks as yolo_off, with the fix', async () => {
    const r = rig([done('p1', 'g1')], {
      goals: { g1: { verificationLevel: 'human', verifiedSha: SHA_A } },
      calls: { git_merge: { ok: false, code: 'not_verified' } },
      yolo: false,
    });
    await r.land();
    expect(r.events).toHaveLength(1);
    expect(r.events[0]?.payload).toMatchObject({
      code: 'land_blocked',
      reason_code: 'yolo_off',
      goal_id: 'g1',
    });
    expect(String(r.events[0]?.payload.reason)).toContain('allowYolo');
    expect(String(r.events[0]?.payload.reason)).not.toContain('retry the item');
  });

  it('the same refusal with YOLO on is not blamed on YOLO', async () => {
    const r = rig([done('p1', 'g1')], {
      goals: { g1: { verificationLevel: 'human', verifiedSha: SHA_A } },
      calls: { git_merge: { ok: false, code: 'not_verified' } },
      yolo: true,
    });
    await r.land();
    expect(r.events[0]?.payload).toMatchObject({ reason_code: 'not_verified' });
  });

  it('an earlier item already on the default branch does not hold a later one back', async () => {
    const r = rig([done('p1', 'g1', 1), done('p2', 'g2', 2)], { landed: [SHA_A] });
    await r.land();
    expect(r.log.map((l) => l.split(':')[1])).toEqual(['g2', 'g2']);
  });

  it.each(['nothing_to_merge', 'ledger_in_flight'])(
    'a merge refused as %s (another process landed it, or is landing it) writes no fyi (review 4, M-C)',
    async (code) => {
      const r = rig([done('p1', 'g1')], { calls: { git_merge: { ok: false, code } } });
      expect(await r.land()).toEqual({ ciNotGreen: false });
      expect(r.events).toEqual([]);
    },
  );

  it('no granted remote is a block event, not a call', async () => {
    const noRemote = rig([done('p1', 'g1')], { remote: undefined });
    await noRemote.land();
    expect(noRemote.log).toEqual([]);
    expect(noRemote.events).toHaveLength(1);
  });

  it('a push refused because the box is unavailable is reported as box_unavailable, never no_branch', async () => {
    const r = rig([done('p1', 'g1')], {
      calls: { git_push: { ok: false, code: 'box_unavailable' } },
    });
    await r.land();
    expect(r.events[0]?.payload).toMatchObject({ reason_code: 'box_unavailable' });
    expect(JSON.stringify(r.events)).not.toContain('no_branch');
  });
});
