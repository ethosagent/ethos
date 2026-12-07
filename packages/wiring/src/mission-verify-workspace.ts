import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type GitBundleOf, isPlainBranchName } from '@ethosagent/tools-missions';
import type { MissionBoxes } from './mission-act-wiring';
import { inBox, MISSION_REPO_DIR } from './mission-docker-host';
import type { HostGit } from './mission-host-git';

/**
 * The exact commit a mission goal's checks run on (docs: mission-guarantees-repo.md, G-MSN-VERIFY).
 * The coder works in `/workspace/repo` of its box; the verifier's checks run on the host, so
 * `materializeGoalCommit` copies the box's committed HEAD to `<state>/missions/<m>/verify/<goal>`
 * and answers THAT sha, which is what `withMissionWorkspace` stamps.
 * Guarantees and their enforcers (mission-verify-workspace.test.ts, mission-verify-merge-e2e.test.ts):
 * - "Only a clean, committed branch is materialized": one box script refuses a non-empty
 *   `git status --porcelain` (`dirty_tree`) and a detached HEAD (`detached_head`); nothing is created.
 * - "The materialized tip is the sha that was read": `createBundleTransfer` refuses `bundle_mismatch`
 *   unless the fsck'd staging tip equals the box's `rev-parse HEAD`.
 * - "The host runs three fixed git commands": init, fetch of `refs/incoming/<branch>` from staging,
 *   detached forced checkout of that sha; `verifyAllowed` in mission-host-git.ts refuses any other.
 * Limitations: verify dirs are never garbage-collected; a fresh checkout has no `node_modules` (the
 * checks install their own deps); the checkout may hold symlinks that point out of it, which the
 * check sandbox exposes the same way it does for any workspace.
 */

const BOX_TIMEOUT_MS = 300_000;
const DIRTY_EXIT = 10;
const DETACHED_EXIT = 11;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const STATE_SCRIPT =
  `set -e; if [ -n "$(git status --porcelain)" ]; then exit ${DIRTY_EXIT}; fi; ` +
  `b=$(git symbolic-ref -q --short HEAD) || exit ${DETACHED_EXIT}; echo "$b"; ` +
  'git rev-parse --verify "HEAD^{commit}"';

export type MaterializeResult =
  | { ok: true; sha: string; dir: string }
  | { ok: false; code: string };

/** `<state>/missions/<missionId>/verify/<goalId>`: where a goal's commit is checked out. */
export const verifyDirOf = (
  stagingDirOf: (missionId: string) => string,
  missionId: string,
  goalId: string,
): string => join(dirname(stagingDirOf(missionId)), 'verify', goalId);

export interface MaterializerDeps {
  host: HostGit;
  boxes: Pick<MissionBoxes, 'managerFor'>;
  stagingDirOf(missionId: string): string;
  bundleOf: GitBundleOf;
}

/**
 * Materializes the committed HEAD of box workspace `goal:<goalId>`. Codes: `dirty_tree`,
 * `detached_head` (the goal's work is not committed: the caller retries), `no_box` (the mission has no
 * box: nothing to materialize), anything else is a failure the caller must treat as fatal. Never throws.
 */
export function createMaterializer(
  d: MaterializerDeps,
): (o: { missionId: string; goalId: string }) => Promise<MaterializeResult> {
  return async ({ missionId, goalId }) => {
    const fail = (code: string): MaterializeResult => ({ ok: false, code });
    const dir = verifyDirOf(d.stagingDirOf, missionId, goalId);
    const key = `goal:${goalId}`;
    try {
      let manager: Awaited<ReturnType<MissionBoxes['managerFor']>>;
      try {
        manager = await d.boxes.managerFor(missionId);
      } catch {
        return fail('box_unavailable');
      }
      if (manager === null) return fail('no_box');
      const state = await inBox(d.boxes, ['sh', '-c', STATE_SCRIPT], {
        missionId,
        key,
        cwd: MISSION_REPO_DIR,
        timeoutMs: BOX_TIMEOUT_MS,
      });
      if (state.code === DIRTY_EXIT) return fail('dirty_tree');
      if (state.code === DETACHED_EXIT) return fail('detached_head');
      const [branch, sha] = state.stdout.trim().split('\n');
      if (state.code !== 0 || branch === undefined || sha === undefined) return fail('box_state');
      if (!isPlainBranchName(branch) || !SHA.test(sha)) return fail('box_state');

      const bundled = await d.bundleOf({ missionId, workspaceKey: key, branch, sha });
      if (!bundled.ok) return fail(bundled.code);

      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const gitDir = join(dir, '.git');
      const steps: string[][] = [
        ['--git-dir', gitDir, 'init'],
        ['--git-dir', gitDir, 'fetch', d.stagingDirOf(missionId), `refs/incoming/${branch}`],
        ['--git-dir', gitDir, '--work-tree', dir, 'checkout', '-q', '-f', '--detach', sha],
      ];
      for (const argv of steps) {
        const r = await d.host(missionId, argv);
        if (r.code !== 0) {
          rmSync(dir, { recursive: true, force: true });
          return fail('checkout_failed');
        }
      }
      return { ok: true, sha, dir };
    } catch {
      rmSync(dir, { recursive: true, force: true });
      return fail('materialize_failed');
    }
  };
}
