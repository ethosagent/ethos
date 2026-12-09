import { spawn as nodeSpawn } from 'node:child_process';
import { dirname } from 'node:path';
import {
  type GitExec,
  type GitExecResult,
  isPlainBranchName,
  normalizeGitRemotePath,
} from '@ethosagent/tools-missions';
import type { MissionBoxes } from './mission-act-wiring';
import { type DockerSpawn, inBox, MISSION_REPO_DIR, runHostProcess } from './mission-docker-host';

/**
 * Host-side git for the mission repo (docs: mission-guarantees-repo.md, G-MSN-GITHOST and G-MSN-GITREPO).
 * The sandbox box has no path to the mission's repo: every `where: 'remote'` git call of the mission
 * tools runs HERE, on the host, through `createHostGitExec`, and only against the mission's granted
 * remote (`grant.git.remote`) or its own staging repo (`<state>/missions/<id>/push-staging.git`).
 * Guarantees and their enforcers (mission-host-git.test.ts, mission-git-host-e2e.test.ts):
 * - "The host git env is exactly PATH, HOME, GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL and
 *   GIT_TERMINAL_PROMPT": `HOST_ENV`, "spawns the resolved git ...". No shell, argv unchanged.
 * - "Only the allow-listed subcommands run, on the granted remote or the staging repo": `allowed`,
 *   `remoteAllowed`, `stagingAllowed`; "refuses everything else without spawning". No `config`,
 *   `gc`, `hook`, `-c core.*`, `notes add`; the only `-c` is `transfer.fsckObjects=true` on a fetch.
 * - "The verify checkout is exactly four commands": under `<verifyRoot>/<mission>/<goal>` (G-MSN-VERIFY),
 *   `--git-dir <dir>/.git` with `init`, `fetch <staging> refs/incoming/<branch>`,
 *   `--work-tree <dir> checkout -q -f --detach <sha>` or `read-tree <40-hex sha>` (no -u, no -m, no
 *   other flag) (`verifyAllowed`); no `-c`, no other source.
 * - "`where: 'remote'` never reaches the box": `createMissionGitExec`, "sends where:remote to the host".
 * - "The push is create-only": `--force-with-lease=refs/heads/<b>:` (the empty expected value means
 *   "the ref must not exist"); `stagingAllowed` accepts no other push form.
 * Limitations: the remote's own `post-receive` hook runs on the host with this env when a push lands
 * (it is the CI runner of `refs/notes/ci`, G-MSN-CI): it executes whatever the repo's owner put there
 * and, because the agent's commits are what it builds, agent-influenced code; the rig that installs
 * the hook must containerize it. The undo's `update-ref` rewind fires no post-receive hook (it does
 * fire `reference-transaction`, git 2.28+).
 */

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MISSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROTECTED = new Set(['main', 'master', 'HEAD']);

export type HostSpawn = DockerSpawn;
/** `git <argv>` on the host for one mission; never throws. `argv` starts with `--git-dir <dir>`. */
export type HostGit = (missionId: string, argv: readonly string[]) => Promise<GitExecResult>;

export interface HostGitDeps {
  spawn?: HostSpawn;
  /** Absolute path of the git binary, resolved at compose time from `path`. */
  bin: string;
  /** The fixed `PATH` of the git process. */
  path: string;
  /** `HOME` of the git process: an ethos-owned directory with no git config in it. */
  home: string;
  /** The mission's granted remote (`charter.grant.git.remote`), or `undefined`. */
  remoteOf(missionId: string): Promise<string | undefined>;
  /** The mission's staging repo path. */
  stagingDirOf(missionId: string): string;
  /** Where verify checkouts live (`verifyRootOf`): outside every state dir, so the check sandbox may bind them. */
  verifyRoot: string;
  timeoutMs?: number;
}

const refuse = (stderr: string): GitExecResult => ({ code: 126, stdout: '', stderr });

const branchOf = (ref: string, prefix: string): string | null => {
  if (!ref.startsWith(prefix)) return null;
  const name = ref.slice(prefix.length);
  return isPlainBranchName(name) ? name : null;
};
export const isSha = (s: string | undefined): s is string => s !== undefined && SHA.test(s);
const underMissionDir = (file: string | undefined, missionDir: string): boolean =>
  file?.startsWith(`${missionDir}/`) === true &&
  file.endsWith('.bundle') &&
  !file.split('/').includes('..') &&
  !/[\s\0]/.test(file);

/** The subcommands that run on the granted remote itself (read, ref moves by compare-and-swap, notes read, seed bundle). */
function remoteAllowed(a: readonly string[], missionDir: string): boolean {
  const [cmd, ...r] = a;
  switch (cmd) {
    case 'rev-parse': {
      const rev = r[1]?.replace(/\^\{commit\}$/, '');
      return (
        r.length === 2 &&
        r[0] === '--verify' &&
        rev !== undefined &&
        (rev === 'HEAD' || branchOf(rev, 'refs/heads/') !== null)
      );
    }
    case 'symbolic-ref':
      return r.length === 2 && r[0] === '--short' && r[1] === 'HEAD';
    case 'merge-base':
      return r.length === 3 && r[0] === '--is-ancestor' && isSha(r[1]) && isSha(r[2]);
    case 'for-each-ref': {
      const fmt = r.length === 2 ? r[0] : undefined;
      const pat = r[r.length - 1];
      return (
        (r.length === 1 || (fmt !== undefined && /^--format=[%()A-Za-z0-9:_ /-]*$/.test(fmt))) &&
        r.length <= 2 &&
        pat !== undefined &&
        (pat === 'refs/heads/' || branchOf(pat, 'refs/heads/') !== null)
      );
    }
    case 'notes':
      // `ci` is the verdict `git_merge` reads; `ci-log` the output a YOLO CI fix item quotes (`ciLogOf`).
      return (
        r.length === 3 &&
        (r[0] === '--ref=ci' || r[0] === '--ref=ci-log') &&
        r[1] === 'show' &&
        isSha(r[2])
      );
    case 'bundle':
      return (
        r.length === 3 &&
        r[0] === 'create' &&
        underMissionDir(r[1], missionDir) &&
        branchOf(r[2] ?? '', 'refs/heads/') !== null
      );
    case 'update-ref': {
      const w = [...r];
      if (w[0] === '--create-reflog') w.shift();
      if (w[0] === '-m') {
        if (!/^[A-Za-z0-9 _.:-]{1,200}$/.test(w[1] ?? '')) return false;
        w.splice(0, 2);
      }
      if (w[0] === '-d') {
        return w.length === 3 && branchOf(w[1] ?? '', 'refs/heads/') !== null && isSha(w[2]);
      }
      return (
        w.length === 3 && branchOf(w[0] ?? '', 'refs/heads/') !== null && isSha(w[1]) && isSha(w[2])
      );
    }
    default:
      return false;
  }
}

/** `<goal>` of `refs/checked/<goal>` when it is a plain goal-id word, else null. */
const checkedName = (ref: string | undefined): string | null => {
  const name = ref?.startsWith('refs/checked/') ? ref.slice('refs/checked/'.length) : undefined;
  return name !== undefined &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) &&
    !name.includes('..')
    ? name
    : null;
};

/** The subcommands that run on the staging repo: init, a bundle fetch with fsck, a tip read, the create-only push. */
function stagingAllowed(a: readonly string[], missionDir: string, remote: string | null): boolean {
  if (a[0] === 'init') return a.length === 2 && a[1] === '--bare';
  if (a[0] === '-c') {
    if (a.length !== 5 || a[1] !== 'transfer.fsckObjects=true' || a[2] !== 'fetch') return false;
    const spec = /^\+refs\/heads\/(.+):refs\/incoming\/(.+)$/.exec(a[4] ?? '');
    return (
      underMissionDir(a[3], missionDir) &&
      spec !== null &&
      isPlainBranchName(spec[1]) &&
      spec[1] === spec[2]
    );
  }
  if (a[0] === 'rev-parse') {
    const rev = a[2]?.replace(/\^\{commit\}$/, '');
    return (
      a.length === 3 &&
      a[1] === '--verify' &&
      rev !== undefined &&
      branchOf(rev, 'refs/incoming/') !== null
    );
  }
  // The lander's check that a verified sha is in staging (`git_push` with `sha`): exactly this shape.
  if (a[0] === 'cat-file') {
    return a.length === 3 && a[1] === '-e' && /^[0-9a-f]{40,64}\^\{commit\}$/.test(a[2] ?? '');
  }
  // The seed pins an earlier goal's checked commit, then bundles that one ref for the next goal's box.
  if (a[0] === 'update-ref') {
    return a.length === 3 && checkedName(a[1]) !== null && isSha(a[2]);
  }
  if (a[0] === 'bundle') {
    return (
      a.length === 4 &&
      a[1] === 'create' &&
      underMissionDir(a[2], missionDir) &&
      checkedName(a[3]) !== null
    );
  }
  if (a[0] === 'push') {
    const lease = /^--force-with-lease=refs\/heads\/(.+):$/.exec(a[1] ?? '');
    const spec = /^([0-9a-f]+):refs\/heads\/(.+)$/.exec(a[3] ?? '');
    const branch = lease?.[1];
    return (
      a.length === 4 &&
      remote !== null &&
      a[2] === remote &&
      branch !== undefined &&
      isPlainBranchName(branch) &&
      !PROTECTED.has(branch) &&
      spec !== null &&
      isSha(spec[1]) &&
      spec[2] === branch
    );
  }
  return false;
}

const GOAL_DIR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const READ_TREE_SHA = /^[0-9a-f]{40}$/;

/**
 * The four commands that materialize one goal's verified commit under `<verifyRoot>/<mission>/<goal>`
 * (`materializeGoalCommit`): init, a fetch of one staging ref, a detached forced checkout of a sha, and
 * `read-tree <sha>` (the index with zeroed stat data).
 * `gitDir` must be exactly `<verifyRoot>/<mission>/<goal>/.git`; the work tree is that goal dir.
 */
function verifyAllowed(
  gitDir: string,
  a: readonly string[],
  verifyRoot: string,
  missionId: string,
  staging: string,
): boolean {
  const prefix = `${verifyRoot}/${missionId}/`;
  if (!gitDir.startsWith(prefix) || !gitDir.endsWith('/.git')) return false;
  const goal = gitDir.slice(prefix.length, -'/.git'.length);
  if (!GOAL_DIR.test(goal) || goal === '..' || goal === '.') return false;
  if (a[0] === 'init') return a.length === 1;
  // Rewrites the index with zeroed stat data (no -u, no -m, no work-tree): the checkout is then
  // byte-identical whenever it is made. Exactly this shape, a 40-hex sha.
  if (a[0] === 'read-tree') return a.length === 2 && READ_TREE_SHA.test(a[1] ?? '');
  if (a[0] === 'fetch') {
    return a.length === 3 && a[1] === staging && branchOf(a[2] ?? '', 'refs/incoming/') !== null;
  }
  const tree = gitDir.slice(0, -'/.git'.length);
  return (
    a.length === 7 &&
    a[0] === '--work-tree' &&
    a[1] === tree &&
    a[2] === 'checkout' &&
    a[3] === '-q' &&
    a[4] === '-f' &&
    a[5] === '--detach' &&
    isSha(a[6])
  );
}

export function createHostGitExec(d: HostGitDeps): HostGit {
  const spawn: HostSpawn = d.spawn ?? ((cmd, args, o) => nodeSpawn(cmd, args, o) as never);
  const run = (argv: readonly string[], gitDir: string): Promise<GitExecResult> =>
    runHostProcess({
      spawn,
      bin: d.bin,
      argv,
      env: {
        PATH: d.path,
        HOME: d.home,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
      cwd: dirname(gitDir),
      timeoutMs: d.timeoutMs,
      timeoutStderr: 'git_timeout',
    });

  return async (missionId, argv) => {
    if (missionId === '' || !MISSION_ID.test(missionId)) return refuse('mission_unknown');
    const [flag, gitDir, ...rest] = argv;
    if (flag !== '--git-dir' || gitDir === undefined) return refuse('argv_refused');
    const staging = d.stagingDirOf(missionId);
    const missionDir = dirname(staging);
    const granted = await d.remoteOf(missionId);
    const remote = granted === undefined ? null : normalizeGitRemotePath(granted);
    if (gitDir === staging) {
      return stagingAllowed(rest, missionDir, remote) ? run(argv, gitDir) : refuse('argv_refused');
    }
    if (gitDir.startsWith(`${d.verifyRoot}/`)) {
      return verifyAllowed(gitDir, rest, d.verifyRoot, missionId, staging)
        ? run(argv, gitDir)
        : refuse('argv_refused');
    }
    if (remote === null) return refuse('no_granted_remote');
    if (gitDir !== remote) return refuse('git_dir_refused');
    return remoteAllowed(rest, missionDir) ? run(argv, gitDir) : refuse('argv_refused');
  };
}

const GIT_TIMEOUT_MS = 120_000;

/**
 * The mission tools' `GitExec`: `remote` goes to the host (`HostGit`, the allow-list above), never
 * the box; `worktree` runs in the box of the calling session (its own `workspaceKey`; the host cwd
 * is never sent) in `MISSION_REPO_DIR`, with no credential in the environment. An empty mission id
 * or a mission with no box answers a failure, not a host run. Never throws.
 */
export function createMissionGitExec(d: {
  host: HostGit;
  boxes: Pick<MissionBoxes, 'managerFor'>;
}): GitExec {
  return async (args, opts) => {
    if (opts.missionId === '') return refuse('mission_unknown');
    if (opts.where === 'remote') return d.host(opts.missionId, args);
    if (opts.workspaceKey === undefined) return refuse('workspace_unknown');
    return inBox(d.boxes, ['git', ...args], {
      missionId: opts.missionId,
      key: opts.workspaceKey,
      cwd: MISSION_REPO_DIR,
      env: { GIT_TERMINAL_PROMPT: '0' },
      timeoutMs: GIT_TIMEOUT_MS,
    });
  };
}
