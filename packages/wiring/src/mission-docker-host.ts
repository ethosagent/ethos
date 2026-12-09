import { spawn as nodeSpawn } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { egressPlan, SANDBOX_WORKSPACE_ROOT } from '@ethosagent/execution-sandbox';
import type {
  ComposeConfigExec,
  DeployWorkspace,
  DockerExecOptions,
  DockerExecResult,
  DockerHostExec,
} from '@ethosagent/tools-missions';
import type { PersonalityConfig } from '@ethosagent/types';
import { type DeployHostPorts, type MissionBoxes, shellQuote } from './mission-act-wiring';

/**
 * The production bindings for a `local` deploy (plan P6; the contract is the header of
 * extensions/tools-missions/src/deploy-local.ts):
 * - `createComposeConfigExec`: `docker <argv>` INSIDE the mission's box through the sandbox
 *   lifecycle manager's `exec` (the same path `git_push` uses). No daemon socket goes into the box.
 * - `createDockerHostExec`: `docker <argv>` OUTSIDE the box, spawned from a binary resolved at
 *   compose time from a FIXED `PATH`, with an environment of exactly `{ PATH, DOCKER_CONFIG }` (a
 *   read-only directory ethos created). No shell; argv words reach docker unchanged; `stdin` is
 *   delivered; a timeout kills the process.
 * - `bindLocalDeployPorts` binds both, plus the box file reads the deploy needs, ONLY for a docker
 *   sandbox provider with a docker binary on the fixed path; otherwise `null` and the caller keeps
 *   `UNBOUND_DEPLOY` (`no_docker_host`).
 * Guarantees and their enforcers (mission-docker-host.test.ts):
 * - "The host process env is exactly PATH and DOCKER_CONFIG": "spawns the resolved binary ...".
 * - "No shell, argv unchanged": same test and "delivers stdin and passes argv words through".
 * - "Only deploy-local's subcommands run on the host": `HOST_SUBCOMMANDS`, "refuses a first word ...".
 * - "`config` runs in the box, everything else on the host": "routes `config` to the box ...".
 * Limitations: the host `docker` talks to whatever daemon the CLI's default context names (the
 * pinned `DOCKER_CONFIG` has no contexts, so the default socket, or `DOCKER_HOST` which is not
 * passed); `HOST_SUBCOMMANDS` does not inspect flags after the first word, which deploy-local's
 * builders alone produce. The workspace root in the box is `${SANDBOX_WORKSPACE_ROOT}/repo` (the seed
 * clone's default dir); a box that keeps the repo elsewhere answers `compose_config_failed`.
 */

/** The fixed `PATH` of the host process and of the binary lookup; never read from the agent's env. */
export const FIXED_DOCKER_PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin';
const HOST_TIMEOUT_MS = 120_000;
const BOX_TIMEOUT_MS = 60_000;
/** The first word of every host call deploy-local.ts makes (`composeArgs` builds `compose ...`). */
const HOST_SUBCOMMANDS: ReadonlySet<string> = new Set(['compose', 'ps', 'inspect', 'image', 'tag']);
const DOCKER_PROVIDERS: ReadonlySet<string> = new Set(['sandbox-docker', 'docker']);

interface ChildLike {
  stdin: {
    write(s: string): unknown;
    end(): unknown;
    on(e: 'error', f: () => void): unknown;
  } | null;
  stdout: { on(e: 'data', f: (b: Buffer) => void): unknown } | null;
  stderr: { on(e: 'data', f: (b: Buffer) => void): unknown } | null;
  on(e: 'close', f: (code: number | null) => void): unknown;
  on(e: 'error', f: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}
export type DockerSpawn = (
  cmd: string,
  args: string[],
  opts: {
    env: Record<string, string>;
    cwd?: string;
    shell: false;
    stdio: ['pipe', 'pipe', 'pipe'];
  },
) => ChildLike;

export interface DockerHostExecDeps {
  spawn: DockerSpawn;
  /** Absolute path of the docker binary, resolved at compose time. */
  bin: string;
  path: string;
  /** The read-only `DOCKER_CONFIG` directory (`prepareDockerConfigDir`). */
  configDir: string;
  timeoutMs?: number;
}

/**
 * The one host spawn of this layer (docker and git): no shell, piped stdio, exactly the given env,
 * a SIGKILL after `timeoutMs` answering `124` with `timeoutStderr`. Never throws; a spawn failure
 * answers `127`.
 */
export function runHostProcess(d: {
  spawn: DockerSpawn;
  bin: string;
  argv: readonly string[];
  env: Record<string, string>;
  cwd: string;
  stdin?: string;
  timeoutMs?: number;
  timeoutStderr: string;
}): Promise<DockerExecResult> {
  return new Promise((resolve) => {
    let child: ChildLike;
    try {
      child = d.spawn(d.bin, [...d.argv], {
        env: d.env,
        cwd: d.cwd,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      return resolve({
        code: 127,
        stdout: '',
        stderr: err instanceof Error ? err.message : 'spawn_failed',
      });
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r: DockerExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      finish({ code: 124, stdout, stderr: d.timeoutStderr });
      child.kill('SIGKILL');
    }, d.timeoutMs ?? HOST_TIMEOUT_MS);
    child.stdout?.on('data', (b) => {
      stdout += b.toString();
    });
    child.stderr?.on('data', (b) => {
      stderr += b.toString();
    });
    child.on('error', (err) => finish({ code: 127, stdout, stderr: err.message }));
    child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }));
    child.stdin?.on('error', () => undefined);
    if (d.stdin !== undefined) child.stdin?.write(d.stdin);
    child.stdin?.end();
  });
}

export function createDockerHostExec(d: DockerHostExecDeps): DockerHostExec {
  return async (argv, opts: DockerExecOptions) => {
    const first = argv[0];
    if (first === undefined || !HOST_SUBCOMMANDS.has(first)) {
      return { code: 126, stdout: '', stderr: 'argv_refused' };
    }
    return runHostProcess({
      spawn: d.spawn,
      bin: d.bin,
      argv,
      // `opts.env` is ignored on purpose: the host env is exactly the two keys below.
      env: { PATH: d.path, DOCKER_CONFIG: d.configDir },
      cwd: d.configDir,
      stdin: opts.stdin,
      timeoutMs: d.timeoutMs,
      timeoutStderr: 'docker_timeout',
    });
  };
}

type BoxManager = NonNullable<Awaited<ReturnType<MissionBoxes['managerFor']>>>;

/** The mission repo inside the box: the seed clone's default dir (`seedGoalWorkspace`, `createMissionGitExec`, deploy). */
export const MISSION_REPO_DIR = `${SANDBOX_WORKSPACE_ROOT}/repo`;

/**
 * The box's git dir when the workspace folder is mounted (G-MSN-WSFOLDER): inside the box only, so the
 * mounted host folder never holds a `.git`. The container env (`GIT_DIR`, `GIT_WORK_TREE`, set at
 * `docker run` by execution-docker-box) points every git in the box at it.
 */
export const MISSION_GIT_DIR = `${SANDBOX_WORKSPACE_ROOT}/.mission-git`;

/** The wall-clock cap of a box script that moves a repo (bundle, seed clone, state read). */
export const REPO_BOX_TIMEOUT_MS = 300_000;

/** What one `inBox` call buffers of stdout unless it asks for more: the box is the agent's. */
export const DEFAULT_BOX_STDOUT_BYTES = 1024 * 1024;
const BOX_STDERR_CHARS = 64 * 1024;

/** `overCap`: the stdout passed `maxStdoutBytes`, the exec was aborted and nothing was kept. */
export type BoxResult = DockerExecResult & { overCap?: true };

/**
 * `docker <argv>` (or any argv) in the box of `missionId` under `key`; failures answer a code, never
 * throw. Stdout is buffered up to `maxStdoutBytes` (default 1 MiB); past it the exec is aborted
 * through its `AbortSignal` and the result is `{ code: 126, overCap: true }` with no output, so a
 * box that streams without end cannot grow host memory. Stderr keeps its first 64 KiB.
 * Pinned by mission-box-cap.test.ts.
 */
export async function inBox(
  boxes: Pick<MissionBoxes, 'managerFor'>,
  argv: readonly string[],
  o: {
    missionId: string;
    key: string;
    cwd?: string;
    env?: Readonly<Record<string, string>>;
    stdin?: string;
    timeoutMs?: number;
    maxStdoutBytes?: number;
  },
): Promise<BoxResult> {
  let manager: BoxManager | null;
  try {
    manager = o.missionId === '' ? null : await boxes.managerFor(o.missionId);
  } catch {
    manager = null;
  }
  if (manager === null) return { code: 126, stdout: '', stderr: 'mission_box_unavailable' };
  const cap = o.maxStdoutBytes ?? DEFAULT_BOX_STDOUT_BYTES;
  const abort = new AbortController();
  let stdout = '';
  let stderr = '';
  let bytes = 0;
  let code = -1;
  try {
    const { chunks } = await manager.exec(
      o.key,
      argv.map(shellQuote).join(' '),
      {
        env: { ...(o.env ?? {}) },
        ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
        ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
        timeoutMs: o.timeoutMs ?? BOX_TIMEOUT_MS,
        signal: abort.signal,
      },
      {},
    );
    for await (const c of chunks) {
      if (c.stream === 'stdout') {
        bytes += Buffer.byteLength(c.data);
        if (bytes > cap) {
          abort.abort();
          return { code: 126, stdout: '', stderr: 'box_output_over_cap', overCap: true };
        }
        stdout += c.data;
      } else if (c.stream === 'stderr') {
        if (stderr.length < BOX_STDERR_CHARS) stderr = (stderr + c.data).slice(0, BOX_STDERR_CHARS);
      } else if (c.stream === 'exit') code = c.code;
    }
  } catch (err) {
    return { code: 126, stdout, stderr: err instanceof Error ? err.message : String(err) };
  }
  return { code, stdout, stderr };
}

export function createComposeConfigExec(
  boxes: Pick<MissionBoxes, 'managerFor'>,
): ComposeConfigExec {
  return (argv, opts) =>
    inBox(boxes, ['docker', ...argv], {
      missionId: opts.missionId,
      key: opts.workspaceKey,
      cwd: opts.cwd,
      env: opts.env,
    });
}

/**
 * Creates `dir` with an empty `config.json` and makes both read-only (dir 0555, file 0444), so the
 * host docker has no credentials, contexts or plugins to load and cannot write any. Idempotent over
 * an existing read-only copy. Throws when it cannot.
 */
export function prepareDockerConfigDir(dir: string): void {
  const file = join(dir, 'config.json');
  try {
    if (readFileSync(file, 'utf8') === '{}\n' && (statSync(dir).mode & 0o222) === 0) return;
  } catch {
    // not there yet
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  try {
    chmodSync(file, 0o600);
  } catch {
    // no file yet
  }
  writeFileSync(file, '{}\n', { mode: 0o600 });
  chmodSync(file, 0o444);
  chmodSync(dir, 0o555);
}

/** The first executable regular file `name` on the colon-separated `path`, or `null`. Sync, read-only. */
export function whichOnPath(name: string, path: string): string | null {
  for (const dir of path.split(':')) {
    if (dir === '' || !dir.startsWith('/')) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch {
      // keep looking
    }
  }
  return null;
}

/**
 * Whether the mission's box has no egress to speak of, as `workspaceOf` reports it to the deploy
 * (`DeployWorkspace.egressBlocked`): the plan the sandbox backend applies to a turn of the mission's
 * personality (`egressPlan` over its `safety.network`, the provider's capabilities and the operator
 * ceiling). Only an `open` plan is `false`: an allowlisted box is narrower than a compose default
 * network, so its deploy stays internal too. Anything that cannot be resolved (no box, no
 * personality, a lookup that throws) is `true`. Pinned by mission-docker-host-egress.test.ts.
 */
export function boxEgressBlockedOf(d: {
  boxes: Pick<MissionBoxes, 'managerFor'>;
  personalityIdOf(missionId: string): Promise<string | undefined>;
  personalities: { get(id: string): PersonalityConfig | undefined };
  ceiling?: readonly string[];
  /**
   * G-MSN-WSNET: whether the mission's docker box runs on the owner-open network (`workspace.network`, open by
   * default). True on a docker box means the box is NOT blocked, whatever the personality policy says. A throw
   * is `true` (blocked). Pinned by mission-docker-host-egress.test.ts.
   */
  ownerOpenOf?: (missionId: string) => Promise<boolean>;
}): (missionId: string) => Promise<boolean> {
  return async (missionId) => {
    try {
      const [manager, id] = await Promise.all([
        d.boxes.managerFor(missionId),
        d.personalityIdOf(missionId),
      ]);
      if (manager !== null && manager.capabilities.provider === 'docker') {
        if ((await d.ownerOpenOf?.(missionId)) === true) return false;
      }
      const personality = id === undefined ? undefined : d.personalities.get(id);
      if (manager === null || personality === undefined) return true;
      return (
        egressPlan(personality.safety?.network, manager.capabilities, d.ceiling).mode !== 'open'
      );
    } catch {
      return true;
    }
  };
}

export interface LocalDeployBindDeps {
  /** The configured sandbox provider name (`execution.sandbox.provider`). */
  provider: string | undefined;
  boxes: Pick<MissionBoxes, 'managerFor'>;
  /** Where the read-only `DOCKER_CONFIG` goes (under the data dir). */
  configDir: string;
  pathEnv?: string;
  which?: (name: string, path: string) => string | null;
  spawn?: DockerSpawn;
  timeoutMs?: number;
  /** `boxEgressBlockedOf`; absent reads as blocked (the deploy must use an internal network). */
  egressBlockedOf?: (missionId: string) => Promise<boolean>;
}

/**
 * Binds the local-deploy ports, or `null` (keep `UNBOUND_DEPLOY`: `no_docker_host`) unless the
 * provider is a docker sandbox, `docker` is found on the fixed path and the config dir can be made.
 */
export function bindLocalDeployPorts(d: LocalDeployBindDeps): DeployHostPorts | null {
  if (d.provider === undefined || !DOCKER_PROVIDERS.has(d.provider)) return null;
  const path = d.pathEnv ?? FIXED_DOCKER_PATH;
  const bin = (d.which ?? whichOnPath)('docker', path);
  if (bin === null) return null;
  try {
    prepareDockerConfigDir(d.configDir);
  } catch {
    return null;
  }
  // `readFile` gets only the workspace, so the mission that owns each key is remembered
  // when `workspaceOf` hands the workspace out (one entry per goal workspace).
  const missionOfKey = new Map<string, string>();
  const boxRun = (w: DeployWorkspace, argv: string[]) =>
    inBox(d.boxes, argv, { missionId: missionOfKey.get(w.key) ?? '', key: w.key, cwd: w.root });
  return {
    composeConfigExec: createComposeConfigExec(d.boxes),
    dockerHostExec: createDockerHostExec({
      spawn: d.spawn ?? ((cmd, args, o) => nodeSpawn(cmd, args, o) as never),
      bin,
      path,
      configDir: d.configDir,
      ...(d.timeoutMs !== undefined ? { timeoutMs: d.timeoutMs } : {}),
    }),
    dockerHostBound: true,
    workspaceOf: async (w) => {
      if (w.goalId === undefined) return null;
      const key = `goal:${w.goalId}`;
      missionOfKey.set(key, w.missionId);
      let egressBlocked = true;
      try {
        egressBlocked = (await d.egressBlockedOf?.(w.missionId)) ?? true;
      } catch {
        // unknown egress is no egress
      }
      return { root: MISSION_REPO_DIR, key, egressBlocked };
    },
    readFile: async (path, w) => {
      const r = await boxRun(w, ['cat', '--', path]);
      return r.code === 0 ? r.stdout : null;
    },
  };
}
