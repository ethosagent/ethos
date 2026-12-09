import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { PreflightProbes } from '@ethosagent/mission-runner';
import { verifyRootOf } from './mission-verify-workspace';
import { createNetworkOpenFor, type MissionNetworkLookup } from './mission-workspace-network';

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
 * dir, `~/.ethos`, the granted git remote or the verify dir (judged by `dev:ino` identity and native realpath, case
 * folded on macOS, not by string compare); no hidden (dot) component below home and nothing under `~/Library`; no symlink in any component (an `lstat` walk, then one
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
  | 'workspace_folder_hidden'
  | 'workspace_folder_library'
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

/** macOS volumes are case-insensitive by default, so there `~/.ETHOS` is `~/.ethos`: compare folded. */
const fold = (s: string): string => (process.platform === 'darwin' ? s.toLowerCase() : s);
const within = (inner: string, outer: string): boolean => {
  const i = fold(inner);
  const o = fold(outer);
  return i === o || i.startsWith(o.endsWith(sep) ? o : o + sep);
};

/** `dev:ino` of what the path names now (symlinks followed), or `null` when it does not exist. */
function idOf(p: string): string | null {
  try {
    const s = statSync(p);
    return `${s.dev}:${s.ino}`;
  } catch {
    return null;
  }
}

/** The ids of the path and of every ancestor that exists. */
function chainIds(p: string): Set<string> {
  const ids = new Set<string>();
  let cur = p;
  for (;;) {
    const id = idOf(cur);
    if (id !== null) ids.add(id);
    const up = dirname(cur);
    if (up === cur) return ids;
    cur = up;
  }
}

/** `realpath` (native: the true on-disk case) of the longest existing prefix, plus the unresolved tail. */
function realish(p: string): string {
  let head = p;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(head), ...tail.reverse());
    } catch {
      const up = dirname(head);
      if (up === head) return p;
      tail.push(basename(head));
      head = up;
    }
  }
}

/**
 * `a` is `b` or inside it. Judged by the strings (as written and as `realpath` spells them, case folded on
 * macOS) AND by identity: `b`'s `dev:ino` is on `a`'s ancestor chain, which no spelling, symlink or case
 * variant gets around. Pinned by the "overlap by identity" cases in `mission-workspace-folder.test.ts`.
 */
function insideOrEqual(a: string, b: string): boolean {
  const as = [a, realish(a)];
  const bs = [b, realish(b)];
  for (const x of as) for (const y of bs) if (within(x, y)) return true;
  const bid = idOf(bs[1] ?? b);
  return bid !== null && chainIds(a).has(bid);
}
const overlaps = (a: string, b: string): boolean => insideOrEqual(a, b) || insideOrEqual(b, a);

/** The path components below the home dir (matched by identity too), or `null` when the path is not under it. */
function belowHome(path: string, home: string): string[] | null {
  const parts = path.split(sep).filter((p) => p !== '');
  const homeId = idOf(home);
  for (let i = parts.length; i >= 0; i--) {
    const prefix = sep + parts.slice(0, i).join(sep);
    const same = homeId !== null ? idOf(prefix) === homeId : fold(prefix) === fold(home);
    if (same) return parts.slice(i);
  }
  return null;
}

const FIX_PICK = 'pick a new folder of your own, for example ~/ethos-work/<mission id>';
const FIX_PLAIN = 'choose a plain folder, for example ~/ethos-work/<mission id>';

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

interface FolderEnvDeps {
  stateDir: string;
  home?: string;
  verifyRoot?: string;
}

/** The vet's environment: `home` defaults to the user's home dir, `verifyRoot` to `verifyRootOf(stateDir)`. */
const folderEnv = (d: FolderEnvDeps, gitRemote: string | undefined): WorkspaceFolderEnv => ({
  home: d.home ?? homedir(),
  stateDir: d.stateDir,
  gitRemote,
  verifyRoot: d.verifyRoot ?? verifyRootOf(d.stateDir),
});

export interface MissionWorkspaceLookup extends MissionNetworkLookup {
  /** `MissionActRuntime.missionOfGoalKey`: the mission a `goal:<id>` workspace key belongs to. */
  missionOfGoalKey(key: string): { missionId: string; goalId: string } | null;
  /** The mission's `workspace.folder` (as written) and its granted git remote; `undefined` for no folder. */
  workspaceFolderOf(
    missionId: string,
  ): Promise<{ folder: string; gitRemote?: string | undefined } | undefined>;
  /**
   * Whether YOLO is active for the mission, and the windows its own failed, exhausted, cancelled or interrupted
   * goals ran in (`strandLeftoverFiles`). Absent: nothing is ever moved.
   */
  strandWindowsOf?(
    missionId: string,
  ): Promise<{ yolo: boolean; windows: StrandWindow[] } | undefined>;
  /** One `fyi` on the mission's timeline (`MissionActRuntime.noteFyi`). */
  noteFyi?(missionId: string, payload: Record<string, unknown>): void;
}

export interface MissionWorkspaceMounts {
  /**
   * Finding 13: `seedGoalWorkspace`'s `strandLeftovers`. Under YOLO, moves a failed goal's leftover files out of the
   * mission's own folder (`strandLeftoverFiles`) and notes it on the timeline (`workspace_leftovers_moved`). `null`:
   * nothing moved (standard mode, no failed goal, no marker, a folder the vet refuses, or no file of that goal).
   */
  strandLeftovers(
    missionId: string,
    entries: ReadonlyArray<{ status: string; path: string }>,
  ): Promise<{ moved: number; dir: string } | null>;
  /**
   * `DockerBoxDeps.ownerOpenNetwork` (G-MSN-WSNET, ADR 0017): true only for a goal box of a mission whose charter
   * reads `open` (absent is open) at this moment. False for every other key (chat turns, jobs, goals of no
   * mission, other providers never ask), before `bind`, and when the charter cannot be read.
   */
  networkOpenFor(spec: { workspaceKey: string }): Promise<boolean>;
  /** `DockerBoxDeps.workspaceMount`: vets and claims at box creation; throws on a refusal. */
  mountFor(
    spec: { workspaceKey: string },
    o?: { claim: boolean },
  ): Promise<{ hostPath: string } | undefined>;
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
export function createMissionWorkspaceMounts(d: FolderEnvDeps): MissionWorkspaceMounts {
  let lookup: MissionWorkspaceLookup | undefined;
  return {
    bind: (l) => {
      lookup = l;
    },
    mountFor: async (spec, o) => {
      const mission = lookup?.missionOfGoalKey(spec.workspaceKey) ?? null;
      if (lookup === undefined || mission === null) return undefined;
      const wanted = await lookup.workspaceFolderOf(mission.missionId);
      if (wanted === undefined) return undefined;
      const r = vetWorkspaceFolder(
        wanted.folder,
        mission.missionId,
        folderEnv(d, wanted.gitRemote),
        // Box creation claims; a restore (`o.claim === false`) only re-vets (review 6 M2).
        { claim: o?.claim !== false },
      );
      if (!r.ok) throw new Error(`${r.code}: ${r.message}. Fix: ${r.fix}`);
      return { hostPath: r.path };
    },
    networkOpenFor: createNetworkOpenFor(() => lookup),
    strandLeftovers: async (missionId, entries) => {
      const l = lookup;
      if (l?.strandWindowsOf === undefined) return null;
      const own = await l.strandWindowsOf(missionId);
      // Standard mode keeps the wait: only YOLO moves anything, and only with a failed goal to blame.
      if (own === undefined || !own.yolo || own.windows.length === 0) return null;
      const wanted = await l.workspaceFolderOf(missionId);
      if (wanted === undefined) return null;
      const r = vetWorkspaceFolder(wanted.folder, missionId, folderEnv(d, wanted.gitRemote), {
        claim: false,
      });
      if (!r.ok) return null;
      const out = strandLeftoverFiles({
        folder: r.path,
        missionId,
        backupRoot: join(d.stateDir, 'missions', missionId, 'stranded'),
        windows: own.windows,
        entries,
      });
      if (out === null || out.moved.length === 0) return null;
      l.noteFyi?.(missionId, {
        code: 'workspace_leftovers_moved',
        title: `moved ${out.moved.length} leftover file${out.moved.length === 1 ? '' : 's'} from failed goal ${out.goalId} to ${out.dir}`,
        goal_id: out.goalId,
        dir: out.dir,
        moved: out.moved.slice(0, 20),
        kept: out.kept.slice(0, 20),
      });
      return { moved: out.moved.length, dir: out.dir };
    },
  };
}

/** A failed (or abandoned) goal of the mission and the time it ran: files changed in it are that goal's. */
export interface StrandWindow {
  goalId: string;
  fromMs: number;
  toMs: number;
}

/**
 * The window an abandoned goal ran in: from the earlier of its start and first event to the latest of its end stamp
 * and last event. A goal that ended before `completed_at` was stamped (an `exhausted` row written earlier) has no
 * end stamp, so its events say how long it ran. Pinned by `mission-seed-strand.test.ts`.
 */
export function strandWindowOf(
  goalId: string,
  goal: { startedAt: number; completedAt?: number | null | undefined },
  events: ReadonlyArray<{ createdAt: number }>,
): StrandWindow {
  let fromMs = goal.startedAt;
  let toMs = Math.max(goal.startedAt, goal.completedAt ?? 0);
  for (const e of events) {
    fromMs = Math.min(fromMs, e.createdAt);
    toMs = Math.max(toMs, e.createdAt);
  }
  return { goalId, fromMs, toMs };
}

/** Slack after a goal's end: a write it started can land on disk a little after its row says it ended. */
const STRAND_SLACK_MS = 60_000;

/** A seed-reported path that is safe to act on: relative, no `..`, no empty or dot segment, not the marker. */
function strandablePath(rel: string): boolean {
  if (rel === '' || rel.startsWith('/') || rel.includes('\0')) return false;
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
  return rel !== MISSION_MARKER;
}

/**
 * Finding 13 (G-MSN-WSFOLDER): moves a failed goal's leftover files out of the mission's OWN mounted folder so the
 * next seed can start, under YOLO only (`MissionWorkspaceMounts.strandLeftovers` decides that). Never deletes: each
 * file is renamed (or copied, then unlinked, across devices) to `<backupRoot>/<goalId>-<time>/<same relative path>`.
 * It acts only when the folder's `.ethos-mission` marker is a regular file naming `missionId` (else `null`), only on
 * paths the seed's `git status` reported as changed or untracked (deleted tracked files are restored from the base
 * by the seed, never here), only on regular files reached with no symlink in any component, and only on a file whose
 * mtime falls inside a window when one of the mission's own failed goals ran (`windows`, plus `STRAND_SLACK_MS`).
 * Anything else is `kept`, so a file the owner edited after the goal ended stays where it is and the seed still
 * refuses. LIMITATION: an owner edit made WHILE the failed goal ran cannot be told apart from the goal's own write
 * by mtime, so it is moved too (into the backup, never lost). Pinned by `mission-seed-strand.test.ts`.
 */
export function strandLeftoverFiles(o: {
  folder: string;
  missionId: string;
  backupRoot: string;
  windows: readonly StrandWindow[];
  entries: ReadonlyArray<{ status: string; path: string }>;
  now?: () => number;
}): { moved: string[]; kept: string[]; goalId: string; dir: string } | null {
  if (markerOf(o.folder) !== o.missionId) return null;
  const moved: string[] = [];
  const kept: string[] = [];
  const plan: Array<{ rel: string; goalId: string }> = [];
  for (const e of o.entries) {
    // A tracked file deleted in the folder has nothing to move: the seed restores it from the base.
    if (e.status.includes('D')) continue;
    if (!strandablePath(e.path)) {
      kept.push(e.path);
      continue;
    }
    const file = regularFileUnder(o.folder, e.path);
    const window =
      file === null
        ? undefined
        : o.windows.find(
            (w) => file.mtimeMs >= w.fromMs && file.mtimeMs <= w.toMs + STRAND_SLACK_MS,
          );
    if (window === undefined) kept.push(e.path);
    else plan.push({ rel: e.path, goalId: window.goalId });
  }
  const newest = [...o.windows].sort((a, b) => b.toMs - a.toMs)[0];
  const goalId =
    plan.find((p) => p.goalId === newest?.goalId)?.goalId ?? plan[0]?.goalId ?? newest?.goalId;
  if (goalId === undefined) return null;
  const stamp = new Date((o.now ?? Date.now)()).toISOString().replace(/[:.]/g, '-');
  const dir = join(o.backupRoot, `${goalId}-${stamp}`);
  for (const { rel } of plan) {
    const from = join(o.folder, ...rel.split('/'));
    const to = join(dir, ...rel.split('/'));
    try {
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      moveFile(from, to);
      moved.push(rel);
    } catch {
      kept.push(rel);
    }
  }
  return { moved, kept, goalId, dir };
}

/** `lstat` of `rel` under `folder` when every component is a real directory and the leaf a regular file, else null. */
function regularFileUnder(folder: string, rel: string): { mtimeMs: number } | null {
  let cur = folder;
  const parts = rel.split('/');
  try {
    for (const [i, part] of parts.entries()) {
      cur = join(cur, part);
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return null;
      if (i < parts.length - 1 ? !st.isDirectory() : !st.isFile()) return null;
      if (i === parts.length - 1) return { mtimeMs: st.mtimeMs };
    }
  } catch {
    return null;
  }
  return null;
}

/** A move that never loses the file: `rename`, else (another device) an exclusive copy, then the unlink. */
function moveFile(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    copyFileSync(from, to, constants.COPYFILE_EXCL);
    unlinkSync(from);
  }
}

/**
 * `PreflightProbes.workspaceFolder`: the vet in its read-only mode (`claim: false`). `home` defaults to the
 * user's home dir and `verifyRoot` to `verifyRootOf(stateDir)`, the same dir the verify checkouts use.
 */
export function createWorkspaceFolderProbe(
  d: FolderEnvDeps,
): NonNullable<PreflightProbes['workspaceFolder']> {
  return async (folder, o) => {
    const r = vetWorkspaceFolder(folder, o.missionId, folderEnv(d, o.gitRemote), { claim: false });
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
  if (insideOrEqual(resolve(env.home), path)) {
    return refuse(
      'workspace_folder_home',
      'workspace.folder is your home folder or a folder that holds it',
      FIX_PICK,
    );
  }
  const clashes: Array<[string | undefined, WorkspaceFolderCode, string]> = [
    [env.stateDir, 'workspace_folder_state_dir', 'the Ethos state folder'],
    [join(env.home, '.ethos'), 'workspace_folder_state_dir', 'the Ethos state folder (~/.ethos)'],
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
  // Review 6 H1: nothing hidden and nothing in ~/Library, where the owner's own tools auto-load config
  // (~/.config/git core.fsmonitor, ~/.ssh, LaunchAgents, fish conf.d, autostart).
  const below = belowHome(path, resolve(env.home));
  if (below !== null && below.some((p) => p.startsWith('.'))) {
    return refuse(
      'workspace_folder_hidden',
      'workspace.folder has a hidden (dot) folder in its path, where tools load their own config',
      FIX_PLAIN,
    );
  }
  if (below !== null && below[0] !== undefined && fold(below[0]) === fold('Library')) {
    return refuse(
      'workspace_folder_library',
      'workspace.folder is inside ~/Library, where macOS loads launch agents and app config',
      FIX_PLAIN,
    );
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
    const spelled = realpathSync.native(path);
    if (spelled !== path) {
      return refuse(
        'workspace_folder_symlink',
        `workspace.folder resolves to ${spelled}`,
        "give the real path, with no symlink in it and in the folder's own letter case",
      );
    }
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
  // `.native`: the true on-disk spelling, so a case variant is not mistaken for the real path (review 6 M1).
  const real = realpathSync.native(path);
  if (real !== path) {
    return refuse(
      'workspace_folder_symlink',
      `workspace.folder resolves to ${real}`,
      'give the real path, with no symlink in it',
    );
  }
  return { ok: true, path: real };
}
