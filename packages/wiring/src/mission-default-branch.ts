import { type GitExec, isPlainBranchName } from '@ethosagent/tools-missions';

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * True when `sha` is on the default branch of the mission's granted bare repo `remote`: HEAD names
 * the branch, its tip is read, and `merge-base --is-ancestor <sha> <tip>` exits 0. Every argv here is
 * on the host-git allow-list (`remoteAllowed`, mission-host-git.ts: `symbolic-ref --short HEAD`,
 * `rev-parse --verify refs/heads/<b>`, `merge-base --is-ancestor <sha> <sha>`), so a refusal is a
 * `false`, never a guess. An empty repo (no default branch yet), an unreadable repo or a malformed
 * `sha` is `false`. Pinned by `mission-version-verifier.test.ts` and `mission-land.test.ts`.
 */
export async function onDefaultBranch(
  exec: GitExec,
  missionId: string,
  remote: string,
  sha: string,
): Promise<boolean> {
  if (!SHA.test(sha)) return false;
  const where = { cwd: remote, missionId, where: 'remote' } as const;
  const git = (...a: string[]) => exec(['--git-dir', remote, ...a], where);
  const head = await git('symbolic-ref', '--short', 'HEAD');
  const branch = head.stdout.trim();
  if (head.code !== 0 || !isPlainBranchName(branch)) return false;
  const tip = await git('rev-parse', '--verify', `refs/heads/${branch}^{commit}`);
  const tipSha = tip.stdout.trim();
  if (tip.code !== 0 || !SHA.test(tipSha)) return false;
  return (await git('merge-base', '--is-ancestor', sha, tipSha)).code === 0;
}

/**
 * True when `ancestor` is an ancestor of (or equal to) `descendant` in the granted bare repo `remote`: one
 * allow-listed `merge-base --is-ancestor <sha> <sha>` (`remoteAllowed`, mission-host-git.ts) that exits 0. A
 * malformed sha or any refusal is `false`. The version verifier's integration proof (`createVersionVerifier`):
 * every build item's checked commit is under the verify goal's. Pinned by `mission-version-verifier.test.ts`.
 */
export async function isAncestorOf(
  exec: GitExec,
  missionId: string,
  remote: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (!SHA.test(ancestor) || !SHA.test(descendant)) return false;
  const where = { cwd: remote, missionId, where: 'remote' } as const;
  const r = await exec(
    ['--git-dir', remote, 'merge-base', '--is-ancestor', ancestor, descendant],
    where,
  );
  return r.code === 0;
}

/** The most bytes of a `refs/notes/ci-log` note read; `ciFailureOf` cuts it further. */
const CI_LOG_READ_MAX = 64 * 1024;

/**
 * The CI output the repo's hook attached to commit `sha` of the granted bare repo `remote`: the note under
 * `refs/notes/ci-log` (one allow-listed `notes --ref=ci-log show <sha>`, `remoteAllowed` in mission-host-git.ts),
 * at most `CI_LOG_READ_MAX` characters; '' when there is none, the read is refused or `sha` is malformed.
 * `LandPort.ciLogOf`: the brief of a YOLO CI fix item (`repairCiRed`). Pinned by `mission-ci-log.test.ts`.
 */
export async function ciLogOf(
  exec: GitExec,
  missionId: string,
  remote: string,
  sha: string,
): Promise<string> {
  if (!SHA.test(sha)) return '';
  const where = { cwd: remote, missionId, where: 'remote' } as const;
  try {
    const r = await exec(['--git-dir', remote, 'notes', '--ref=ci-log', 'show', sha], where);
    return r.code === 0 ? r.stdout.slice(0, CI_LOG_READ_MAX) : '';
  } catch {
    return '';
  }
}

/**
 * The commit `branch` points at on the granted bare repo `remote`, or '' when it is absent, unreadable or not a
 * plain branch name (one allow-listed `rev-parse --verify refs/heads/<branch>^{commit}`). `LandPort.branchTip`:
 * the lander uses it to see a `mission/<goalId>` the coder pushed itself. Pinned by `mission-version-verifier.test.ts`.
 */
export async function branchTipOf(
  exec: GitExec,
  missionId: string,
  remote: string,
  branch: string,
): Promise<string> {
  if (!isPlainBranchName(branch)) return '';
  const where = { cwd: remote, missionId, where: 'remote' } as const;
  const tip = await exec(
    ['--git-dir', remote, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
    where,
  );
  const sha = tip.stdout.trim();
  return tip.code === 0 && SHA.test(sha) ? sha : '';
}
