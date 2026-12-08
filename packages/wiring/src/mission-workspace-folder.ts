import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { PreflightProbes } from '@ethosagent/mission-runner';
import { verifyRootOf } from './mission-verify-workspace';

/**
 * G-MSN-WSFOLDER (docs/content/security/security-boundary/mission-guarantees-repo.md#g-msn-wsfolder, ADR 0016): the ONE
 * host folder a mission's docker box may mount read-write (`charter.workspace.folder`). The vet runs on the host,
 * with raw `node:fs` (carve-out: .claude/rules/fs-carveouts-host.md; Storage follows symlinks, has no lstat and
 * no realpath, and this is not `~/.ethos/`), in two modes of one function:
 * - `claim: false` (preflight, `createMissionEnvironment`): judges the path, changes nothing.
 * - `claim: true` (box creation, `createMissionWorkspaceMounts`): creates the folder 0700 and writes the
 *   `.ethos-mission` marker on first use, and returns the realpath that docker is given as the bind source.
 * Guarantees and the test that pins each (`__tests__/mission-workspace-folder.test.ts`): an absolute path with no
 * docker-syntax characters; not `/`, the home dir or an ancestor of it; not inside, equal to or above the state
 * dir, the granted git remote or the verify dir; no symlink in any component (an `lstat` walk, then one
 * `realpath` that must equal the walked path); a directory owned by this user; on first use empty or absent (a
 * `.git` at its top is refused by name); on later uses the marker holds this mission's id, so two missions
 * never share a folder.
 * Limitations: the walk and the later docker bind are two steps, so a swap between them is not excluded (the
 * folder is owner-only 0700 and docker is given the realpath, which narrows it to a race by the same user);
 * the marker is a file in the folder, so the agent can edit it (it can already write any file there).
 */

export const MISSION_MARKER = '.ethos-mission';

export interface WorkspaceFolderEnv {
  /** The owner's home dir (`~` expands to it). */
  home: string;
  /** The ethos state dir (`ETHOS_STATE_DIR` or `~/.ethos`). */
  stateDir: string;
  /** `grant.git.remote`, when the mission has one. */
  gitRemote?: string | undefined;
  /** The OS cache dir verify checkouts go to (`verifyRootOf`). */
  verifyRoot: string;
}

export type WorkspaceFolderCode =
  | 'workspace_folder_not_absolute'
  | 'workspace_folder_bad_chars'
  | 'workspace_folder_root'
  | 'workspace_folder_home'
  | 'workspace_folder_state_dir'
  | 'workspace_folder_git_remote'
  | 'workspace_folder_verify_dir'
  | 'workspace_folder_symlink'
  | 'workspace_folder_not_directory'
  | 'workspace_folder_not_owner'
  | 'workspace_folder_unreadable'
  | 'workspace_folder_has_git'
  | 'workspace_folder_not_empty'
  | 'workspace_folder_marker_mismatch';

export type WorkspaceFolderVet =
  | { ok: true; path: string }
  | { ok: false; code: WorkspaceFolderCode; message: string; fix: string };

const refuse = (code: WorkspaceFolderCode, message: string, fix: string): WorkspaceFolderVet => ({
  ok: false,
  code,
  message,
  fix,
});

const within = (inner: string, outer: string): boolean =>
  inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
const overlaps = (a: string, b: string): boolean => within(a, b) || within(b, a);

const FIX_PICK = 'pick a new folder of your own, for example ~/ethos-work/<mission id>';

/** The marker's mission id, or `null` when there is no regular-file marker (a symlink or a dir is not one). */
function markerOf(dir: string): string | null {
  const file = join(dir, MISSION_MARKER);
  try {
    if (!lstatSync(file).isFile()) return null;
    return readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

export interface MissionWorkspaceLookup {
  /** `MissionActRuntime.missionOfGoalKey`: the mission a `goal:<id>` workspace key belongs to. */
  missionOfGoalKey(key: string): { missionId: string; goalId: string } | null;
  /** The mission's `workspace.folder` (as written) and its granted git remote; `undefined` for no folder. */
  workspaceFolderOf(
    missionId: string,
  ): Promise<{ folder: string; gitRemote?: string | undefined } | undefined>;
}

export interface MissionWorkspaceMounts {
  /** `DockerBoxDeps.workspaceMount`: vets and claims at box creation; throws on a refusal. */
  mountFor(spec: { workspaceKey: string }): Promise<{ hostPath: string } | undefined>;
  /** Called once the mission runtime exists (`MissionActBinding.bind`). Before it every box has no mount. */
  bind(lookup: MissionWorkspaceLookup): void;
}

/**
 * The enforcer at box creation (G-MSN-WSFOLDER): the docker box provider asks it for each new box. Only a
 * mission goal's box (`goal:<id>` that resolves to a mission with a `workspace.folder`) gets a mount; the
 * folder is vetted AGAIN here (`claim: true`: created 0700 with the marker on first use) and the realpath is
 * what docker binds. A refusal throws, so no docker process starts. Built before the sandbox runtime and
 * bound after the mission runtime, like the grant gate. Pinned by `__tests__/mission-workspace-mounts.test.ts`.
 */
export function createMissionWorkspaceMounts(d: {
  stateDir: string;
  home?: string;
  verifyRoot?: string;
}): MissionWorkspaceMounts {
  let lookup: MissionWorkspaceLookup | undefined;
  return {
    bind: (l) => {
      lookup = l;
    },
    mountFor: async (spec) => {
      const mission = lookup?.missionOfGoalKey(spec.workspaceKey) ?? null;
      if (lookup === undefined || mission === null) return undefined;
      const wanted = await lookup.workspaceFolderOf(mission.missionId);
      if (wanted === undefined) return undefined;
      const r = vetWorkspaceFolder(
        wanted.folder,
        mission.missionId,
        {
          home: d.home ?? homedir(),
          stateDir: d.stateDir,
          gitRemote: wanted.gitRemote,
          verifyRoot: d.verifyRoot ?? verifyRootOf(d.stateDir),
        },
        { claim: true },
      );
      if (!r.ok) throw new Error(`${r.code}: ${r.message}. Fix: ${r.fix}`);
      return { hostPath: r.path };
    },
  };
}

/**
 * `PreflightProbes.workspaceFolder`: the vet in its read-only mode (`claim: false`). `home` defaults to the
 * user's home dir and `verifyRoot` to `verifyRootOf(stateDir)`, the same dir the verify checkouts use.
 */
export function createWorkspaceFolderProbe(d: {
  stateDir: string;
  home?: string;
  verifyRoot?: string;
}): NonNullable<PreflightProbes['workspaceFolder']> {
  return async (folder, o) => {
    const r = vetWorkspaceFolder(
      folder,
      o.missionId,
      {
        home: d.home ?? homedir(),
        stateDir: d.stateDir,
        gitRemote: o.gitRemote,
        verifyRoot: d.verifyRoot ?? verifyRootOf(d.stateDir),
      },
      { claim: false },
    );
    return r.ok ? { ok: true } : { ok: false, code: r.code, message: r.message, fix: r.fix };
  };
}

export function vetWorkspaceFolder(
  folder: string,
  missionId: string,
  env: WorkspaceFolderEnv,
  o: { claim: boolean },
): WorkspaceFolderVet {
  const expanded =
    folder === '~' ? env.home : folder.startsWith('~/') ? join(env.home, folder.slice(2)) : folder;
  if (/[\0\r\n",]/.test(expanded)) {
    return refuse(
      'workspace_folder_bad_chars',
      'the folder path has a comma, a double quote or a control character',
      'rename the folder so its path has none of them',
    );
  }
  if (!expanded.startsWith('/')) {
    return refuse(
      'workspace_folder_not_absolute',
      `workspace.folder "${folder}" is not an absolute path`,
      'give an absolute path or one that starts with ~/',
    );
  }
  const path = resolve(expanded);
  if (path === sep) {
    return refuse('workspace_folder_root', 'workspace.folder is /', FIX_PICK);
  }
  if (within(env.home, path)) {
    return refuse(
      'workspace_folder_home',
      'workspace.folder is your home folder or a folder that holds it',
      FIX_PICK,
    );
  }
  const clashes: Array<[string | undefined, WorkspaceFolderCode, string]> = [
    [env.stateDir, 'workspace_folder_state_dir', 'the Ethos state folder'],
    [env.gitRemote, 'workspace_folder_git_remote', 'the granted git remote'],
    [env.verifyRoot, 'workspace_folder_verify_dir', 'the verify checkout folder'],
  ];
  for (const [other, code, name] of clashes) {
    if (other !== undefined && other !== '' && overlaps(path, resolve(other))) {
      return refuse(
        code,
        `workspace.folder is inside, equal to or above ${name} (${other})`,
        FIX_PICK,
      );
    }
  }

  // lstat every component: a symlink anywhere on the way is refused, never followed.
  let cur: string = sep;
  let missing = false;
  for (const part of path.split(sep).filter((p) => p !== '')) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        return refuse(
          'workspace_folder_symlink',
          `${cur} is a symlink`,
          'give the real path, with no symlink in it',
        );
      }
      if (!st.isDirectory()) {
        return refuse('workspace_folder_not_directory', `${cur} is not a folder`, FIX_PICK);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        missing = true;
        break;
      }
      return refuse('workspace_folder_unreadable', `${cur} cannot be read`, FIX_PICK);
    }
  }

  if (!missing) {
    const uid = process.getuid?.();
    if (uid !== undefined && lstatSync(path).uid !== uid) {
      return refuse(
        'workspace_folder_not_owner',
        'workspace.folder is owned by another user',
        FIX_PICK,
      );
    }
    let entries: string[];
    try {
      entries = readdirSync(path);
    } catch {
      return refuse('workspace_folder_unreadable', 'workspace.folder cannot be listed', FIX_PICK);
    }
    if (entries.length > 0) {
      const marked = markerOf(path);
      if (marked === null) {
        return entries.includes('.git')
          ? refuse(
              'workspace_folder_has_git',
              'workspace.folder already holds a git repository',
              'point it at an empty folder: the mission keeps its own git history outside the folder',
            )
          : refuse(
              'workspace_folder_not_empty',
              'workspace.folder is not empty and was not made for a mission',
              'point it at an empty or new folder',
            );
      }
      if (marked !== missionId) {
        return refuse(
          'workspace_folder_marker_mismatch',
          `workspace.folder belongs to mission "${marked}"`,
          'each mission needs its own folder',
        );
      }
    }
  }

  if (!o.claim) return { ok: true, path };
  if (missing) mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  if (markerOf(path) === null) {
    // `wx`: exclusive create, never through a symlink the agent planted after the check.
    const fd = openSync(join(path, MISSION_MARKER), 'wx', 0o600);
    try {
      writeSync(fd, `${missionId}\n`);
    } finally {
      closeSync(fd);
    }
  }
  const real = realpathSync(path);
  if (real !== path) {
    return refuse(
      'workspace_folder_symlink',
      `workspace.folder resolves to ${real}`,
      'give the real path, with no symlink in it',
    );
  }
  return { ok: true, path: real };
}
