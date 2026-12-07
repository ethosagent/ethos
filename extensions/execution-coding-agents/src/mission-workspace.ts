import { shQuote } from './relay';

/** Where a mission box keeps its repository and its per-goal worktrees (inside the box). */
export const DEFAULT_MISSION_REPO_DIR = '/workspace/repo';
export const DEFAULT_MISSION_WORKTREES_DIR = '/workspace/goals';

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_DIR = /^\/[A-Za-z0-9_./-]*$/;

/**
 * The goal's own worktree directory inside the mission box: `<worktreesDir>/<goalId>`. Throws on a
 * goal id or dir that is not plain path-safe text, so nothing is interpolated into a shell line
 * unchecked. Pinned by `sandbox-host.test.ts`, "mission worktree".
 */
export function missionWorktreeDir(worktreesDir: string, goalId: string): string {
  if (!SAFE_ID.test(goalId)) throw new Error(`mission worktree: unsafe goal id "${goalId}"`);
  if (!SAFE_DIR.test(worktreesDir) || worktreesDir.includes('..')) {
    throw new Error(`mission worktree: unsafe directory "${worktreesDir}"`);
  }
  return `${worktreesDir.replace(/\/+$/, '')}/${goalId}`;
}

/**
 * One idempotent shell line that gives the goal its own detached `git worktree` of the mission
 * repo: a second run for the same goal reuses the directory. Run inside the box, never on the host.
 */
export function buildMissionWorktreeCommand(repoDir: string, dir: string): string {
  if (!SAFE_DIR.test(repoDir) || repoDir.includes('..')) {
    throw new Error(`mission worktree: unsafe repo directory "${repoDir}"`);
  }
  const d = shQuote(dir);
  return `test -e ${d}/.git || { mkdir -p ${shQuote(dir.slice(0, dir.lastIndexOf('/')) || '/')} && git -C ${shQuote(repoDir)} worktree add --detach ${d}; }`;
}
