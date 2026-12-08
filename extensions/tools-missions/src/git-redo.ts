import { type GitExec, isPlainBranchName } from './git';
import { normalizeGitRemotePath } from './git-remote';
import { asRecord } from './shared';

/**
 * The owner's redo of an undone `git_push` or `git_merge` (`MissionActionLedger.redo`; wiring binds
 * these as `redoPorts`). Each port has a read-only `check` and an `apply` that is a compare-and-swap.
 *
 * Guarantees and their enforcers (pinned by `__tests__/git-redo.test.ts`, real git):
 * - "Only what was verified": `check` refuses `not_verified` unless the row's goal's verifiedSha
 *   (`verifiedShaOf`, wiring reads the goal store) is exactly the recorded sha (`to` of a merge).
 * - "A push redo lands from host staging, create-only": `check` needs the sha in the mission's staging
 *   repo (`cat-file -e`, else `sha_not_staged`) and the branch absent on the remote (`branch_exists`,
 *   or `already_there` at that very sha); `apply` pushes from staging with
 *   `--force-with-lease=refs/heads/<b>:` (the ref must not exist), the push form `git_push` uses.
 * - "A merge redo is a fast-forward only": `check` reads the default branch; absent (an empty repo)
 *   counts as contained, at the sha is `already_merged`, otherwise it must be an ancestor of the sha
 *   (`merge-base --is-ancestor`, else `not_fast_forward`). The commit must already be in the remote
 *   (`sha_not_on_remote`: redo the push first, which brings it from staging). `apply` moves the ref
 *   with `update-ref <ref> <to> <from>` (a compare-and-swap: a branch that moved since `check` fails).
 * The recipe `check` returns is the redo row's own undo recipe, in the shape the class's undo port reads.
 */

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_SHA = '0'.repeat(40);
const PROTECTED = new Set(['main', 'master', 'HEAD']);
const ref = (branch: string): string => `refs/heads/${branch}`;

export type GitRedoCheck = { ok: true; recipe: unknown } | { ok: false; code: string };
export type GitRedoApply = { ok: true; result?: unknown } | { ok: false; error: string };
export interface GitRedoPort {
  check(recipe: unknown, action: unknown): Promise<GitRedoCheck>;
  apply(recipe: unknown, action: unknown): Promise<GitRedoApply>;
}

export interface GitRedoDeps {
  exec: GitExec;
  /** The goal's current verifiedSha, or null/undefined when it has none (or the goal is gone). */
  verifiedShaOf(goalId: string): string | null | undefined | Promise<string | null | undefined>;
}

interface ActionRef {
  missionId: string;
  goalId: string | null;
  id: string;
}

function actionRef(action: unknown): ActionRef {
  const a = asRecord(action);
  return {
    missionId: typeof a.missionId === 'string' ? a.missionId : '',
    goalId: typeof a.goalId === 'string' ? a.goalId : null,
    id: typeof a.id === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(a.id) ? a.id : 'action',
  };
}

async function verified(d: GitRedoDeps, a: ActionRef, sha: string): Promise<boolean> {
  if (a.goalId === null) return false;
  try {
    return (await d.verifiedShaOf(a.goalId)) === sha;
  } catch {
    return false;
  }
}

function pushRecipe(recipe: unknown): { remote: string; branch: string; sha: string } | null {
  const r = asRecord(recipe);
  const remote = normalizeGitRemotePath(r.remote);
  if (
    remote === null ||
    remote !== r.remote ||
    !isPlainBranchName(r.branch) ||
    PROTECTED.has(r.branch) ||
    typeof r.sha !== 'string' ||
    !SHA.test(r.sha)
  ) {
    return null;
  }
  return { remote, branch: r.branch, sha: r.sha };
}

/** `redoPorts.git_push`: pushes the recorded sha from the mission's staging repo, create-only. */
export function createGitPushRedoPort(
  d: GitRedoDeps & { stagingDirOf?: (missionId: string) => string },
): GitRedoPort {
  return {
    check: async (recipe, action) => {
      const r = pushRecipe(recipe);
      if (r === null) return { ok: false, code: 'invalid_recipe' };
      const a = actionRef(action);
      if (!(await verified(d, a, r.sha))) return { ok: false, code: 'not_verified' };
      const staging = d.stagingDirOf?.(a.missionId);
      if (staging === undefined) return { ok: false, code: 'sha_not_staged' };
      const has = await d.exec(['--git-dir', staging, 'cat-file', '-e', `${r.sha}^{commit}`], {
        cwd: staging,
        missionId: a.missionId,
        where: 'remote',
      });
      if (has.code !== 0) return { ok: false, code: 'sha_not_staged' };
      const listed = await d.exec(
        ['--git-dir', r.remote, 'for-each-ref', '--format=%(objectname)', ref(r.branch)],
        { cwd: r.remote, missionId: a.missionId, where: 'remote' },
      );
      if (listed.code !== 0) return { ok: false, code: 'remote_unreadable' };
      const now = listed.stdout.trim().split(/\s+/)[0] ?? '';
      if (now === r.sha) return { ok: false, code: 'already_there' };
      if (now !== '') return { ok: false, code: 'branch_exists' };
      return { ok: true, recipe: r };
    },
    apply: async (recipe, action) => {
      const r = pushRecipe(recipe);
      const a = actionRef(action);
      const staging = d.stagingDirOf?.(a.missionId);
      if (r === null || staging === undefined) return { ok: false, error: 'invalid_recipe' };
      const out = await d.exec(
        [
          '--git-dir',
          staging,
          'push',
          `--force-with-lease=${ref(r.branch)}:`,
          r.remote,
          `${r.sha}:${ref(r.branch)}`,
        ],
        { cwd: r.remote, missionId: a.missionId, where: 'remote' },
      );
      return out.code === 0
        ? { ok: true, result: { pushed: r.branch, sha: r.sha } }
        : { ok: false, error: `push_failed: ${out.stderr.trim().slice(0, 300)}` };
    },
  };
}

function mergeRecipe(
  recipe: unknown,
): { remote: string; branch: string; from: string; to: string } | null {
  const r = asRecord(recipe);
  const remote = normalizeGitRemotePath(r.remote);
  if (
    remote === null ||
    remote !== r.remote ||
    !isPlainBranchName(r.branch) ||
    typeof r.from !== 'string' ||
    !SHA.test(r.from) ||
    typeof r.to !== 'string' ||
    !SHA.test(r.to)
  ) {
    return null;
  }
  return { remote, branch: r.branch, from: r.from, to: r.to };
}

/** `redoPorts.git_merge`: fast-forwards the default branch back to the recorded `to`. */
export function createGitMergeRedoPort(d: GitRedoDeps): GitRedoPort {
  return {
    check: async (recipe, action) => {
      const r = mergeRecipe(recipe);
      if (r === null) return { ok: false, code: 'invalid_recipe' };
      const a = actionRef(action);
      if (!(await verified(d, a, r.to))) return { ok: false, code: 'not_verified' };
      const where = { cwd: r.remote, missionId: a.missionId, where: 'remote' } as const;
      const git = (...args: string[]) => d.exec(['--git-dir', r.remote, ...args], where);
      // `--is-ancestor X X` exits 0 only when commit X is in the repo: an object check on the allow-list.
      const present = await git('merge-base', '--is-ancestor', r.to, r.to);
      if (present.code !== 0) return { ok: false, code: 'sha_not_on_remote' };
      const head = await git('rev-parse', '--verify', `${ref(r.branch)}^{commit}`);
      const out = head.stdout.trim();
      const current = head.code === 0 && SHA.test(out) ? out : null;
      if (current === r.to) return { ok: false, code: 'already_merged' };
      if (current !== null) {
        const anc = await git('merge-base', '--is-ancestor', current, r.to);
        if (anc.code === 1) return { ok: false, code: 'not_fast_forward' };
        if (anc.code !== 0) return { ok: false, code: 'remote_unreadable' };
      }
      return { ok: true, recipe: { ...r, from: current ?? ZERO_SHA } };
    },
    apply: async (recipe, action) => {
      const r = mergeRecipe(recipe);
      if (r === null) return { ok: false, error: 'invalid_recipe' };
      const a = actionRef(action);
      const out = await d.exec(
        [
          '--git-dir',
          r.remote,
          'update-ref',
          '--create-reflog',
          '-m',
          `ethos redo ${a.id}`,
          ref(r.branch),
          r.to,
          r.from,
        ],
        { cwd: r.remote, missionId: a.missionId, where: 'remote' },
      );
      return out.code === 0
        ? { ok: true, result: { merged: r.branch, to: r.to, from: r.from } }
        : { ok: false, error: `branch_moved: ${out.stderr.trim().slice(0, 300)}` };
    },
  };
}
