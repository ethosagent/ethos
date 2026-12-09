import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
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
 * - "The cache dirs are ours alone": every dir from `ethos` down to the goal dir must be a real
 *   directory (lstat, never a symlink) owned by this uid with no group/other write bit, else
 *   `materialize_failed` and nothing is removed or created through it (`isPrivateDir`, `chainTo`;
 *   pinned by mission-verify-workspace.test.ts "refuses a symlinked <mission> dir" / "group-writable").
 * - "The host runs four fixed git commands": init, fetch of `refs/incoming/<branch>` from staging,
 *   detached forced checkout of that sha, `read-tree <sha>`; `verifyAllowed` in mission-host-git.ts
 *   refuses any other. The reflog is then removed, so a rebuild of the same sha lists the same bytes
 *   (pinned by mission-verify-workspace.test.ts "a second apart").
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
  if (o.platform === 'win32' && local !== undefined && win32.isAbsolute(local)) return local;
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

/**
 * True when `dir` is a real directory (not a symlink), owned by this process's uid (the check is
 * skipped where `process.getuid` does not exist, win32), and writable by neither group nor other.
 */
function isPrivateDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory()) return false; // lstat: a symlink is not a directory here
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) return false;
    return process.platform === 'win32' || (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

/** `<verifyRoot>/../..` (the `ethos` cache dir) down to `leaf`, each inclusive. */
function chainTo(verifyRoot: string, leaf: string): string[] {
  const out: string[] = [];
  for (let d = leaf; ; d = dirname(d)) {
    out.unshift(d);
    if (d === dirname(dirname(verifyRoot))) return out;
    if (dirname(d) === d) return out;
  }
}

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
    let vetted = false;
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

      // The cache dir may be shared with other local users: vet every dir from `ethos` down to the
      // mission dir BEFORE removing or creating anything through it (a symlinked `<mission>` would
      // otherwise redirect the rm and the checkout), then vet the fresh goal dir.
      mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
      if (!chainTo(d.verifyRoot, dirname(dir)).every(isPrivateDir))
        return fail('materialize_failed');
      vetted = true;
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { mode: 0o700 });
      if (!isPrivateDir(dir)) {
        rmSync(dir, { recursive: true, force: true });
        return fail('materialize_failed');
      }
      const gitDir = join(dir, '.git');
      const steps: string[][] = [
        ['--git-dir', gitDir, 'init'],
        ['--git-dir', gitDir, 'fetch', d.stagingDirOf(missionId), `refs/incoming/${branch}`],
        ['--git-dir', gitDir, '--work-tree', dir, 'checkout', '-q', '-f', '--detach', sha],
        // Zeroes the index's stat data (no -u): the same sha lists the same bytes, however long apart.
        ['--git-dir', gitDir, 'read-tree', sha],
      ];
      for (const argv of steps) {
        const r = await d.host(missionId, argv);
        if (r.code !== 0) {
          rmSync(dir, { recursive: true, force: true });
          return fail('checkout_failed');
        }
      }
      // The reflog holds timestamps: the baseline listing includes `.git` and must not differ per rebuild.
      rmSync(join(gitDir, 'logs'), { recursive: true, force: true });
      return { ok: true, sha, dir };
    } catch {
      if (vetted) rmSync(dir, { recursive: true, force: true });
      return fail('materialize_failed');
    }
  };
}
