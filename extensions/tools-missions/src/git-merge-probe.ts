import { type GitExec, isPlainBranchName } from './git';
import { normalizeGitRemotePath } from './git-remote';
import type { CiState } from './merge-ci';
import { asRecord } from './shared';

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The `probes.git_merge` runner for reconcile (an intent row a timeout left open): reads the granted
 * bare repo's default branch. The merged commit an ancestor of it (or equal) is `done`; the branch
 * still at the recorded `from` is `failed`; anything else (it moved elsewhere, an unreadable recipe
 * or repo, a remote that is not a normal-form path) is `unknown`. Read-only (`rev-parse`,
 * `merge-base --is-ancestor`); no ref is written. Pinned by git-merge-probe.test.ts.
 */
export function createGitMergeProbe(
  exec: GitExec,
): (action: {
  missionId: string;
  undoRecipeJson: string | null;
}) => Promise<'done' | 'failed' | 'unknown'> {
  return async (action) => {
    let r: Record<string, unknown>;
    try {
      r = asRecord(JSON.parse(action.undoRecipeJson ?? 'null'));
    } catch {
      return 'unknown';
    }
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
      return 'unknown';
    }
    const where = { cwd: remote, missionId: action.missionId, where: 'remote' } as const;
    const git = (...a: string[]) => exec(['--git-dir', remote, ...a], where);
    try {
      const head = await git('rev-parse', '--verify', `refs/heads/${r.branch}^{commit}`);
      const now = head.stdout.trim();
      if (head.code !== 0 || !SHA.test(now)) return 'unknown';
      if (now === r.from) return 'failed';
      const anc = await git('merge-base', '--is-ancestor', r.to, now);
      return anc.code === 0 ? 'done' : 'unknown';
    } catch {
      return 'unknown';
    }
  };
}

/**
 * The local `ciOf` port of `git_merge`: CI for a commit of the granted bare repo is the text of its
 * note under `refs/notes/ci` (`git notes --ref=ci show <sha>`), which the repo's post-receive hook
 * writes after running the CI script. Exactly `green`, `red` or `pending` (after trimming); no note,
 * any other text, a git failure or a remote that is not a normal-form path is `none`, which
 * `git_merge` refuses (`ci_not_green`). Pinned by git-merge-probe.test.ts.
 * The note is read on the HOST for the mission's own id (`where: 'remote'`, the host git allow-list in
 * wiring's mission-host-git.ts); an empty mission id is `none`. The box has no path to the repo, so
 * the agent cannot write a note itself; the note is the CI result as far as the repo's hook is.
 * Limitation: the hook runs agent-influenced code on the host (G-MSN-CI): the rig must containerize it.
 */
export function createGitNotesCi(
  exec: GitExec,
): (commit: { missionId: string; remote: string; sha: string }) => Promise<CiState> {
  return async ({ missionId, remote: raw, sha }) => {
    const remote = normalizeGitRemotePath(raw);
    if (missionId === '' || remote === null || remote !== raw || !SHA.test(sha)) return 'none';
    try {
      const r = await exec(['--git-dir', remote, 'notes', '--ref=ci', 'show', sha], {
        cwd: remote,
        missionId,
        where: 'remote',
      });
      const text = r.stdout.trim();
      return r.code === 0 && (text === 'green' || text === 'red' || text === 'pending')
        ? text
        : 'none';
    } catch {
      return 'none';
    }
  };
}
