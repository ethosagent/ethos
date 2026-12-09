// P3: `createVersionVerifier` passes a version only when every plan item is done, verified and LANDED
// (an ancestor of the default branch at level 2+, a done pr_open at level 1), and (plan C2) its verify item's
// commit holds every build item's at level 2+. Enforcer: `createVersionVerifier`; the git half is
// `onDefaultBranch` and `isAncestorOf` over the host-git allow-list.

import type { GitExec } from '@ethosagent/tools-missions';
import { describe, expect, it } from 'vitest';
import { branchTipOf, isAncestorOf, onDefaultBranch } from '../mission-default-branch';
import { createVersionVerifier } from '../mission-version-verifier';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
/** The verify goal's checked commit. */
const V = 'd'.repeat(40);
const VV = 'vv-v0-000000000000';

/**
 * A fake host git: `HEAD` is `main` at TIP; `landed` is the set of shas that are ancestors of it.
 * `merge-base --is-ancestor <x> <V>` (the integration proof) answers from `under` (default: every sha).
 */
function fakeGit(
  landed: string[],
  o: { headCode?: number; tipCode?: number; under?: string[] } = {},
) {
  const argv: string[][] = [];
  const exec: GitExec = async (args) => {
    argv.push([...args]);
    const [, , cmd, ...rest] = args;
    if (cmd === 'symbolic-ref') {
      return { code: o.headCode ?? 0, stdout: 'main\n', stderr: '' };
    }
    if (cmd === 'rev-parse') return { code: o.tipCode ?? 0, stdout: `${TIP}\n`, stderr: '' };
    if (cmd === 'merge-base') {
      const [, sha = '', onto = ''] = rest;
      const ok = onto === TIP ? landed.includes(sha) : (o.under ?? [sha]).includes(sha);
      return { code: ok ? 0 : 1, stdout: '', stderr: '' };
    }
    return { code: 126, stdout: '', stderr: 'argv_refused' };
  };
  return { exec, argv };
}

type Item = {
  id: string;
  state: string;
  goalId: string | null;
  sourceKind?: string;
  versionId?: string;
};

function verifier(
  items: Item[],
  o: {
    level?: number;
    landed?: string[];
    goals?: Record<string, { verificationLevel: string; verifiedSha: string | null }>;
    actions?: Array<{ actionClass: string; state: string; goalId: string | null }>;
    noRemote?: boolean;
    noGit?: boolean;
    landable?: (i: { missionId: string; goalId: string; sha: string }) => Promise<boolean>;
    /** The version's verify item (default: done, goal `gv` verified at V, landed); `null`: none. */
    verify?: Item | null;
    /** The shas the integration proof finds under V (default: every one). */
    under?: string[];
  } = {},
) {
  // The verify goal's commit has landed (and, at level 1, opened its PR) unless a test says otherwise.
  const git = fakeGit([...(o.landed ?? []), V], o.under ? { under: o.under } : {});
  const verify = o.verify === undefined ? done(VV, 'gv') : o.verify;
  const all = verify === null ? items : [...items, verify];
  const goals = {
    g1: { verificationLevel: 'verified', verifiedSha: A },
    gv: { verificationLevel: 'verified', verifiedSha: V },
    ...o.goals,
  };
  const v = createVersionVerifier({
    view: {
      getMission: () => ({ id: 'm1', level: o.level ?? 2 }) as never,
      listBacklog: () => all.map((i) => ({ sourceKind: 'plan', versionId: 'v0', ...i })) as never,
      listActions: () =>
        [...(o.actions ?? []), { actionClass: 'pr_open', state: 'done', goalId: 'gv' }] as never,
    },
    goals: {
      get: (id) => (goals as Record<string, unknown>)[id] as never,
    },
    gitExec: o.noGit === true ? undefined : git.exec,
    remoteOf: async () => (o.noRemote === true ? undefined : '/srv/app.git'),
    ...(o.landable === undefined ? {} : { landable: o.landable }),
  });
  const run = (skipped?: string[]) =>
    v.verify({
      missionId: 'm1',
      versionId: 'v0',
      specJson: '{}',
      specSha256: 'x',
      ...(skipped ? { skipped } : {}),
    });
  return { run, git };
}

const done = (id: string, goalId: string | null = 'g1'): Item => ({ id, state: 'done', goalId });

describe('createVersionVerifier', () => {
  it('passes when every plan item is done, verified and an ancestor of the default branch', async () => {
    const v = verifier([done('p1')], { landed: [A] });
    expect(await v.run()).toEqual({ passed: true, level: 'verified' });
    // Only allow-listed argv reach the host: HEAD, the tip and the ancestor test for the verify goal and
    // the item, then the integration proof (the item's commit under the verify goal's).
    expect(v.git.argv.map((a) => a[2])).toEqual([
      'symbolic-ref',
      'rev-parse',
      'merge-base',
      'symbolic-ref',
      'rev-parse',
      'merge-base',
      'merge-base',
    ]);
    expect(v.git.argv.at(-1)).toEqual([
      '--git-dir',
      '/srv/app.git',
      'merge-base',
      '--is-ancestor',
      A,
      V,
    ]);
  });

  it('fails when the verified commit has not landed', async () => {
    expect((await verifier([done('p1')], { landed: [] }).run()).passed).toBe(false);
  });

  it('fails with no plan item, and for any item that is not done', async () => {
    expect((await verifier([], { landed: [A] }).run()).passed).toBe(false);
    for (const state of ['proposed', 'adopted', 'in_goal', 'failed', 'parked', 'rejected']) {
      const v = verifier([done('p1'), { id: 'p2', state, goalId: 'g1' }], { landed: [A] });
      expect((await v.run()).passed, state).toBe(false);
    }
  });

  it('leaves out a rejected item named in skipped, and only a rejected one', async () => {
    const skipped = { id: 'p2', state: 'rejected', goalId: 'g9' };
    expect((await verifier([done('p1'), skipped], { landed: [A] }).run(['p2'])).passed).toBe(true);
    const failed = { id: 'p2', state: 'failed', goalId: 'g9' };
    expect((await verifier([done('p1'), failed], { landed: [A] }).run(['p2'])).passed).toBe(false);
    expect((await verifier([skipped], { landed: [A] }).run(['p2'])).passed).toBe(false);
  });

  it('ignores items of another version or kind', async () => {
    const v = verifier(
      [
        done('p1'),
        { id: 'o', state: 'failed', goalId: null, versionId: 'v9' },
        { id: 'b', state: 'adopted', goalId: null, sourceKind: 'brief' },
      ],
      { landed: [A] },
    );
    expect((await v.run()).passed).toBe(true);
  });

  it('fails when the goal is not verified, has no sha, or is another level', async () => {
    for (const goal of [
      { verificationLevel: 'verified_host', verifiedSha: A },
      { verificationLevel: 'unverified', verifiedSha: A },
      { verificationLevel: 'verified', verifiedSha: null },
    ]) {
      expect(
        (await verifier([done('p1')], { landed: [A], goals: { g1: goal } }).run()).passed,
      ).toBe(false);
    }
    expect((await verifier([done('p1', null)], { landed: [A] }).run()).passed).toBe(false);
  });

  it('every item must have landed, not just one', async () => {
    const goals = {
      g1: { verificationLevel: 'verified', verifiedSha: A },
      g2: { verificationLevel: 'verified', verifiedSha: B },
    };
    const items = [done('p1', 'g1'), done('p2', 'g2')];
    expect((await verifier(items, { goals, landed: [A] }).run()).passed).toBe(false);
    expect((await verifier(items, { goals, landed: [A, B] }).run()).passed).toBe(true);
  });

  it('level 2 without a git port or a granted remote never passes', async () => {
    expect((await verifier([done('p1')], { landed: [A], noGit: true }).run()).passed).toBe(false);
    expect((await verifier([done('p1')], { landed: [A], noRemote: true }).run()).passed).toBe(
      false,
    );
  });

  it('level 1 needs a done pr_open of the goal', async () => {
    const open = { actionClass: 'pr_open', state: 'done', goalId: 'g1' };
    expect((await verifier([done('p1')], { level: 1, actions: [open] }).run()).passed).toBe(true);
    expect((await verifier([done('p1')], { level: 1 }).run()).passed).toBe(false);
    for (const bad of [
      { ...open, state: 'failed' },
      { ...open, goalId: 'g2' },
      { ...open, actionClass: 'git_push' },
    ]) {
      expect((await verifier([done('p1')], { level: 1, actions: [bad] }).run()).passed).toBe(false);
    }
  });

  it('level 0 never passes', async () => {
    expect((await verifier([done('p1')], { level: 0, landed: [A] }).run()).passed).toBe(false);
  });

  // Plan C2: the verify item's goal proves the integrated head.
  describe('the version verify item', () => {
    const items = [done('p1', 'g1'), done('p2', 'g2')];
    const goals = { g2: { verificationLevel: 'verified', verifiedSha: B } };

    it('passes only when every build commit is an ancestor of the verify commit', async () => {
      expect((await verifier(items, { goals, landed: [A, B] }).run()).passed).toBe(true);
      const v = verifier(items, { goals, landed: [A, B], under: [A] });
      expect(await v.run()).toEqual({ passed: false, level: 'unverified' });
      // The refused proof was asked about B under V.
      expect(v.git.argv.at(-1)?.slice(-2)).toEqual([B, V]);
    });

    it('a version with no verify item, or two, never passes', async () => {
      expect((await verifier([done('p1')], { landed: [A], verify: null }).run()).passed).toBe(
        false,
      );
      const twice = verifier([done('p1'), done('vv-v0-111111111111', 'gv')], { landed: [A] });
      expect((await twice.run()).passed).toBe(false);
    });

    it('a verify item alone (every build item skipped) never passes', async () => {
      const skipped = { id: 'p1', state: 'rejected', goalId: 'g1' };
      expect((await verifier([skipped], { landed: [A] }).run(['p1'])).passed).toBe(false);
    });

    it('the verify item must be done, verified or landable, and landed', async () => {
      for (const state of ['adopted', 'in_goal', 'failed', 'parked']) {
        const v = verifier([done('p1')], { landed: [A], verify: { id: VV, state, goalId: 'gv' } });
        expect((await v.run()).passed, state).toBe(false);
      }
      const unverified = { gv: { verificationLevel: 'unverified', verifiedSha: V } };
      expect((await verifier([done('p1')], { landed: [A], goals: unverified }).run()).passed).toBe(
        false,
      );
      // Its commit is not on main: the head it checked was never integrated.
      const off = verifier([done('p1')], {
        landed: [A],
        goals: { gv: { verificationLevel: 'verified', verifiedSha: TIP } },
      });
      expect((await off.run()).passed).toBe(false);
    });

    it('is verified when the verify goal converged verified, even over YOLO-accepted human build goals', async () => {
      const human = { g1: { verificationLevel: 'human', verifiedSha: A }, ...goals };
      const yoloAccepted = async () => true;
      const v = verifier(items, { goals: human, landed: [A, B], landable: yoloAccepted });
      expect(await v.run()).toEqual({ passed: true, level: 'verified' });
    });

    it('standard mode: a human build goal nobody accepted still refuses, whatever the verify goal says', async () => {
      const human = { g1: { verificationLevel: 'human', verifiedSha: A }, ...goals };
      const v = verifier(items, { goals: human, landed: [A, B], landable: async () => false });
      expect((await v.run()).passed).toBe(false);
    });

    it('takes the verify goal level: a landable human verify goal makes the version human', async () => {
      const humanVerify = { ...goals, gv: { verificationLevel: 'human', verifiedSha: V } };
      const v = verifier(items, { goals: humanVerify, landed: [A, B], landable: async () => true });
      expect(await v.run()).toEqual({ passed: true, level: 'human' });
    });

    it('level 1 needs the verify goal PR too, and makes no integration proof', async () => {
      const open = { actionClass: 'pr_open', state: 'done', goalId: 'g1' };
      const v = verifier([done('p1')], { level: 1, actions: [open], under: [] });
      expect(await v.run()).toEqual({ passed: true, level: 'verified' });
      expect(v.git.argv).toEqual([]);
    });
  });

  // A `human` goal counts only through `landableAt` (the merge gate's own predicate, injected as `landable`)
  // at its verifiedSha, with that sha landed.
  describe('a human-level goal', () => {
    const human = { g1: { verificationLevel: 'human', verifiedSha: A } };
    const asked: Array<[string, string, string]> = [];
    const landable =
      (ok: boolean) => async (i: { missionId: string; goalId: string; sha: string }) => {
        asked.push([i.missionId, i.goalId, i.sha]);
        return ok;
      };

    it('counts when landableAt says so and the sha landed', async () => {
      const v = verifier([done('p1')], { goals: human, landed: [A], landable: landable(true) });
      expect(await v.run()).toEqual({ passed: true, level: 'verified' });
      expect(asked.at(-1)).toEqual(['m1', 'g1', A]);
    });

    it('does not count when landableAt refuses, or without a predicate', async () => {
      expect(
        (
          await verifier([done('p1')], {
            goals: human,
            landed: [A],
            landable: landable(false),
          }).run()
        ).passed,
      ).toBe(false);
      expect((await verifier([done('p1')], { goals: human, landed: [A] }).run()).passed).toBe(
        false,
      );
    });

    it('does not count when its commit has not landed', async () => {
      const v = verifier([done('p1')], { goals: human, landed: [], landable: landable(true) });
      expect((await v.run()).passed).toBe(false);
    });
  });
});

// `LandPort.branchTip` (the lander's check for a `mission/<goalId>` the coder pushed itself): the commit a remote
// branch points at, '' when it is absent; one allow-listed `rev-parse --verify refs/heads/<b>^{commit}`.
describe('branchTipOf', () => {
  it('answers the sha, and an empty string for a missing branch or a branch name that could be an option', async () => {
    const seen: string[][] = [];
    const exec: GitExec = async (args) => {
      seen.push([...args]);
      return args.includes('refs/heads/mission/g1^{commit}')
        ? { code: 0, stdout: `${A}\n`, stderr: '' }
        : { code: 128, stdout: '', stderr: 'fatal' };
    };
    expect(await branchTipOf(exec, 'm1', '/r.git', 'mission/g1')).toBe(A);
    expect(await branchTipOf(exec, 'm1', '/r.git', 'mission/g2')).toBe('');
    expect(await branchTipOf(exec, 'm1', '/r.git', '--delete')).toBe('');
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual([
      '--git-dir',
      '/r.git',
      'rev-parse',
      '--verify',
      'refs/heads/mission/g1^{commit}',
    ]);
  });
});

describe('onDefaultBranch', () => {
  it('is false for a malformed sha, an unreadable HEAD and an empty repo, without a guess', async () => {
    expect(await onDefaultBranch(fakeGit([A]).exec, 'm1', '/r.git', 'not-a-sha')).toBe(false);
    expect(await onDefaultBranch(fakeGit([A], { headCode: 128 }).exec, 'm1', '/r.git', A)).toBe(
      false,
    );
    expect(await onDefaultBranch(fakeGit([A], { tipCode: 128 }).exec, 'm1', '/r.git', A)).toBe(
      false,
    );
    expect(await onDefaultBranch(fakeGit([A]).exec, 'm1', '/r.git', A)).toBe(true);
  });
});

describe('isAncestorOf', () => {
  it('asks one allow-listed merge-base and refuses a malformed sha without asking', async () => {
    const git = fakeGit([], { under: [A] });
    expect(await isAncestorOf(git.exec, 'm1', '/r.git', A, V)).toBe(true);
    expect(await isAncestorOf(git.exec, 'm1', '/r.git', B, V)).toBe(false);
    expect(await isAncestorOf(git.exec, 'm1', '/r.git', '--all', V)).toBe(false);
    expect(git.argv).toHaveLength(2);
  });
});
