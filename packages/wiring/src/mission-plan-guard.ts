import type { MissionBoxes } from './mission-act-wiring';
import { inBox, MISSION_REPO_DIR, REPO_BOX_TIMEOUT_MS } from './mission-docker-host';

/**
 * A mission goal's planning turn (`goal:<id>:plan`) runs readmitted contained exec in the box repo,
 * BEFORE the verifier's `captureBaseline`. Without this guard a plan turn could `git commit` or edit
 * a file and the verifier would take that tamper as the baseline (ADR 0015, G-MSN-EXEC).
 * Enforcer: `createPlanRepoGuard`, called by `nativeTurn` in mission-act-binding.ts; pinned by
 * mission-plan-guard.test.ts. The git dir and work tree come from the box's own `GIT_DIR` /
 * `GIT_WORK_TREE` env when the owner's folder is mounted, so every call is `git -C <repo dir>`.
 * Limitations: a gitignored file the plan creates is not removed; an edit to a file that was already
 * modified or already untracked before planning is not detected; when planning did change something,
 * uncommitted tracked edits that existed before planning are reset with it.
 */
export interface PlanRepoState {
  head: string;
  /** The symbolic ref HEAD pointed at ('' when detached). */
  ref: string;
  /** `git stash create`: names the tracked working-tree content ('' when clean). */
  stash: string;
  status: string;
  untracked: string[];
}

export interface PlanUndo {
  changed: boolean;
  ok: boolean;
  headMoved: boolean;
  dirty: boolean;
}

export interface PlanRepoGuard {
  /** `null`: the repo could not be read (the caller fails closed). */
  snapshot(missionId: string, key: string): Promise<PlanRepoState | null>;
  /** Compares to `before`; reverts when the plan turn changed the repo. `ok: false`: the revert failed. */
  undo(missionId: string, key: string, before: PlanRepoState): Promise<PlanUndo>;
}

export function createPlanRepoGuard(boxes: Pick<MissionBoxes, 'managerFor'>): PlanRepoGuard {
  const run = (missionId: string, key: string, argv: string[]) =>
    inBox(boxes, argv, {
      missionId,
      key,
      cwd: MISSION_REPO_DIR,
      timeoutMs: REPO_BOX_TIMEOUT_MS,
    });
  const git = (missionId: string, key: string, args: string[]) =>
    run(missionId, key, ['git', '-C', MISSION_REPO_DIR, ...args]);
  const nul = (s: string): string[] => s.split('\0').filter((p) => p !== '');
  const listUntracked = (missionId: string, key: string) =>
    git(missionId, key, ['ls-files', '-o', '--exclude-standard', '-z']);

  async function read(missionId: string, key: string): Promise<PlanRepoState | null> {
    const head = await git(missionId, key, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (head.code !== 0) return null;
    const ref = await git(missionId, key, ['symbolic-ref', '-q', 'HEAD']);
    const stash = await git(missionId, key, ['stash', 'create']);
    const status = await git(missionId, key, ['status', '--porcelain', '-z', '-uall']);
    const untracked = await listUntracked(missionId, key);
    if (stash.code !== 0 || status.code !== 0 || untracked.code !== 0) return null;
    return {
      head: head.stdout.trim(),
      ref: ref.code === 0 ? ref.stdout.trim() : '',
      stash: stash.stdout.trim(),
      status: status.stdout,
      untracked: nul(untracked.stdout),
    };
  }

  return {
    snapshot: read,
    undo: async (missionId, key, before) => {
      const after = await read(missionId, key);
      if (after === null) return { changed: true, ok: false, headMoved: false, dirty: false };
      const headMoved = after.head !== before.head || after.ref !== before.ref;
      const dirty =
        after.status !== before.status ||
        after.stash !== before.stash ||
        after.untracked.some((p) => !before.untracked.includes(p));
      if (!headMoved && !dirty) return { changed: false, ok: true, headMoved, dirty };
      const fail = { changed: true, ok: false, headMoved, dirty };
      if (before.ref !== '') {
        const back = await git(missionId, key, ['symbolic-ref', 'HEAD', before.ref]);
        if (back.code !== 0) return fail;
      }
      const reset = await git(missionId, key, ['reset', '-q', '--hard', before.head]);
      if (reset.code !== 0) return fail;
      const now = await listUntracked(missionId, key);
      if (now.code !== 0) return fail;
      const made = nul(now.stdout).filter((p) => !before.untracked.includes(p));
      if (made.length > 0) {
        const rm = await run(missionId, key, [
          'sh',
          '-c',
          'for p; do rm -rf -- "$p"; done',
          'sh',
          ...made,
        ]);
        if (rm.code !== 0) return fail;
      }
      return { changed: true, ok: true, headMoved, dirty };
    },
  };
}
