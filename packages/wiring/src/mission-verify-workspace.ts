import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { type GitBundleOf, isPlainBranchName } from '@ethosagent/tools-missions';
import type { MissionBoxes } from './mission-act-wiring';
import { inBox, MISSION_REPO_DIR, REPO_BOX_TIMEOUT_MS } from './mission-docker-host';
import { type HostGit, isSha } from './mission-host-git';

/**
 * The exact commit a mission goal's checks run on (docs: mission-guarantees-repo.md, G-MSN-VERIFY).
 * The coder works in `/workspace/repo` of its box; the verifier's checks run on the host, so
 * `materializeGoalCommit` copies the box's committed HEAD to `<verifyRoot>/<m>/<goal>` and answers
 * THAT sha, which is what `withMissionWorkspace` stamps. The root is the OS cache dir, derived from
 * the state dir (`verifyRootOf`), NOT inside it: the check sandbox's `vetBindMountSource` refuses a
 * bind inside the ethos home (pinned by mission-verify-root.test.ts, which runs the real vet).
 * Guarantees and their enforcers (mission-verify-workspace.test.ts, mission-verify-merge-e2e.test.ts):
 * - "Only a clean, committed branch is materialized": one box script refuses a non-empty
 *   `git status --porcelain` (`dirty_tree`) and a detached HEAD (`detached_head`); nothing is created.
 * - "The materialized tip is the sha that was read": `createBundleTransfer` refuses `bundle_mismatch`
 *   unless the fsck'd staging tip equals the box's `rev-parse HEAD`.
 * - "The host runs three fixed git commands": init, fetch of `refs/incoming/<branch>` from staging,
 *   detached forced checkout of that sha; `verifyAllowed` in mission-host-git.ts refuses any other.
 * Limitations: verify dirs are never garbage-collected (the OS may purge a cache dir, which only costs a
 * re-materialize: every call recreates its dir); a fresh checkout has no `node_modules` (the
 * checks install their own deps); the checkout may hold symlinks that point out of it, which the
 * check sandbox exposes the same way it does for any workspace.
 */

const DIRTY_EXIT = 10;
const DETACHED_EXIT = 11;

const STATE_SCRIPT =
  `set -e; if [ -n "$(git status --porcelain)" ]; then exit ${DIRTY_EXIT}; fi; ` +
  `b=$(git symbolic-ref -q --short HEAD) || exit ${DETACHED_EXIT}; echo "$b"; ` +
  'git rev-parse --verify "HEAD^{commit}"';

export type MaterializeResult =
  | { ok: true; sha: string; dir: string }
  | { ok: false; code: string };

/**
 * The OS cache directory the verify root lives under (H1: it must be OUTSIDE every state dir, because
 * `vetBindMountSource` refuses a bind inside the ethos home). macOS `~/Library/Caches` (shared with
 * Docker Desktop by default, like all of `/Users`), Windows `%LOCALAPPDATA%`, else an absolute
 * `$XDG_CACHE_HOME` or `~/.cache`. Pure: tests pass `home` and `env`. Pinned by mission-verify-root.test.ts.
 */
export function verifyCacheBase(o: {
  platform: NodeJS.Platform;
  home: string;
  env: Record<string, string | undefined>;
}): string {
  if (o.platform === 'darwin') return join(o.home, 'Library', 'Caches');
  const local = o.env.LOCALAPPDATA;
  if (o.platform === 'win32' && local !== undefined && local !== '') return local;
  const xdg = o.env.XDG_CACHE_HOME;
  return xdg !== undefined && isAbsolute(xdg) ? xdg : join(o.home, '.cache');
}

/** `<cache>/ethos/mission-verify/<hash of stateDir>`: one root per state dir, never inside it. */
export const verifyRootOf = (
  stateDir: string,
  cacheBase: string = verifyCacheBase({
    platform: process.platform,
    home: homedir(),
    env: process.env,
  }),
): string =>
  join(
    cacheBase,
    'ethos',
    'mission-verify',
    createHash('sha256').update(resolve(stateDir)).digest('hex').slice(0, 16),
  );

/** `<verifyRoot>/<missionId>/<goalId>`: where a goal's commit is checked out. */
export const verifyDirOf = (verifyRoot: string, missionId: string, goalId: string): string =>
  join(verifyRoot, missionId, goalId);

export interface MaterializerDeps {
  host: HostGit;
  boxes: Pick<MissionBoxes, 'managerFor'>;
  /** The staging repo the box bundle is fetched into (still under the state dir; never bind-mounted). */
  stagingDirOf(missionId: string): string;
  /** `verifyRootOf(stateDir)`: the same root `createHostGitExec` allows. */
  verifyRoot: string;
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
    const dir = verifyDirOf(d.verifyRoot, missionId, goalId);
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
        timeoutMs: REPO_BOX_TIMEOUT_MS,
      });
      if (state.code === DIRTY_EXIT) return fail('dirty_tree');
      if (state.code === DETACHED_EXIT) return fail('detached_head');
      const [branch, sha] = state.stdout.trim().split('\n');
      if (state.code !== 0 || branch === undefined || sha === undefined) return fail('box_state');
      if (!isPlainBranchName(branch) || !isSha(sha)) return fail('box_state');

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
