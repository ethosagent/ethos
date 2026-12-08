// P3: `createVersionVerifier` passes a version only when every plan item is done, verified and LANDED
// (an ancestor of the default branch at level 2+, a done pr_open at level 1). Enforcer:
// `createVersionVerifier`; the git half is `onDefaultBranch` over the host-git allow-list.

import type { GitExec } from '@ethosagent/tools-missions';
import { describe, expect, it } from 'vitest';
import { branchTipOf, onDefaultBranch } from '../mission-default-branch';
import { createVersionVerifier } from '../mission-version-verifier';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const TIP = 'c'.repeat(40);

/** A fake host git: `HEAD` is `main` at TIP; `landed` is the set of shas that are ancestors of it. */
function fakeGit(landed: string[], o: { headCode?: number; tipCode?: number } = {}) {
  const argv: string[][] = [];
  const exec: GitExec = async (args) => {
    argv.push([...args]);
    const [, , cmd, ...rest] = args;
    if (cmd === 'symbolic-ref') {
      return { code: o.headCode ?? 0, stdout: 'main\n', stderr: '' };
    }
    if (cmd === 'rev-parse') return { code: o.tipCode ?? 0, stdout: `${TIP}\n`, stderr: '' };
    if (cmd === 'merge-base') {
      return { code: landed.includes(rest[1] ?? '') ? 0 : 1, stdout: '', stderr: '' };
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
  } = {},
) {
  const git = fakeGit(o.landed ?? []);
  const v = createVersionVerifier({
    view: {
      getMission: () => ({ id: 'm1', level: o.level ?? 2 }) as never,
      listBacklog: () => items.map((i) => ({ sourceKind: 'plan', versionId: 'v0', ...i })) as never,
      listActions: () => (o.actions ?? []) as never,
    },
    goals: {
      get: (id) =>
        (o.goals ?? { g1: { verificationLevel: 'verified', verifiedSha: A } })[id] as never,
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
    // Only allow-listed argv reach the host: HEAD, the tip, then the ancestor test.
    expect(v.git.argv.map((a) => a[2])).toEqual(['symbolic-ref', 'rev-parse', 'merge-base']);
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

  // A `human` goal counts only through `landableAt` (the merge gate's own predicate, injected as `landable`)
  // at its verifiedSha, with that sha landed; the version is then `human`, not `verified`.
  describe('a human-level goal', () => {
    const human = { g1: { verificationLevel: 'human', verifiedSha: A } };
    const asked: Array<[string, string, string]> = [];
    const landable =
      (ok: boolean) => async (i: { missionId: string; goalId: string; sha: string }) => {
        asked.push([i.missionId, i.goalId, i.sha]);
        return ok;
      };

    it('counts when landableAt says so and the sha landed, and reports level human', async () => {
      const v = verifier([done('p1')], { goals: human, landed: [A], landable: landable(true) });
      expect(await v.run()).toEqual({ passed: true, level: 'human' });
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

    it('is verified only when every goal is: a mix reports human', async () => {
      const goals = { ...human, g2: { verificationLevel: 'verified', verifiedSha: B } };
      const items = [done('p1', 'g1'), done('p2', 'g2')];
      const v = verifier(items, { goals, landed: [A, B], landable: landable(true) });
      expect(await v.run()).toEqual({ passed: true, level: 'human' });
      const all = verifier(items.slice(1), { goals, landed: [B], landable: landable(true) });
      expect(await all.run()).toEqual({ passed: true, level: 'verified' });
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
