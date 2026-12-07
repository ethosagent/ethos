// Shared fakes for the Task 3.2 / 3.2b tests. tools-missions may not import mission-runner
// (ARCHITECTURE.md layers), so the ledger and the sandbox are structural fakes; the real ledger's
// run/undo contract is pinned by mission-runner's action-ledger.test.ts and, for a deploy undo, by
// packages/wiring/src/__tests__/mission-deploy-undo.test.ts.
import type { ToolContext } from '@ethosagent/types';
import {
  type CanaryPort,
  createDeployTool,
  createRollbackTool,
  type DeployActionRow,
  type DeployBudgetPort,
  type DeployDeps,
  type DeployLedgerPort,
  type DeployRecordInput,
  type RemoteDeployPort,
} from '../deploy';
import {
  type ComposeConfigExec,
  type DockerExecOptions,
  type DockerExecResult,
  type DockerHostExec,
  INSPECT_FORMAT,
  projectNameOf,
} from '../deploy-local';

export const ROOT = '/work/app';
export const COMPOSE = 'docker-compose.yml';
export const PORT = 3000;
export const LOCAL_TARGET = `deploy:local:${PORT}:${COMPOSE}`;
/** The fixed compose project of mission `m1` and this target. */
export const PROJECT = projectNameOf('m1', PORT, COMPOSE);

export const composeWith = (service: string): string =>
  `services:\n  web:\n    image: app:1\n${service}`;
/** The raw file in the workspace. The fake `config` does not read it: it answers `world.resolved`. */
export const OK_COMPOSE = composeWith(`    ports:\n      - "127.0.0.1:3000:3000"\n`);

export const LOOP_PORT = {
  mode: 'ingress',
  host_ip: '127.0.0.1',
  target: 3000,
  published: String(PORT),
  protocol: 'tcp',
};
const DEFAULT_NET = { default: { name: `${PROJECT}_default`, ipam: {} } };
/** What `docker compose config --format json` prints (shape taken from compose v2.29). */
export const resolvedWith = (
  service: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
): Record<string, unknown> => ({
  name: PROJECT,
  networks: DEFAULT_NET,
  services: {
    web: {
      command: null,
      entrypoint: null,
      image: 'app:1',
      networks: { default: null },
      ...service,
    },
  },
  ...top,
});
/** What `checkResolvedCompose` injects into every service; a stack that has it already is unchanged by it. */
export const HARDENED = {
  cap_drop: ['ALL'],
  security_opt: ['no-new-privileges:true'],
  pids_limit: 256,
  mem_limit: 1024 * 1024 * 1024,
};
/** A stack as `up` must receive it: hardened, no bind mount (a bind never reaches the host daemon). */
export const OK_RESOLVED = resolvedWith({ ...HARDENED, ports: [LOOP_PORT] });
/** The bytes `up`, `ps` and `down` must receive on stdin for `OK_RESOLVED`. */
export const OK_CONFIG = JSON.stringify(OK_RESOLVED);

/** `docker compose <sub>` as the tools must spell it: fixed project, no env file, config on stdin. */
export const dc = (sub: string, file = '-'): string =>
  `compose -p ${PROJECT} --env-file /dev/null --project-directory ${ROOT} -f ${file} ${sub}`;
export const UP = dc('up -d --no-build --pull never');
export const FILE = `${ROOT}/${COMPOSE}`;
/** The `config` call as `vetCompose` first spells it: on the file, `--no-env-resolution` first. */
export const CONFIG = dc('config --no-env-resolution --format json', FILE);
/** The same call for a CLI that has no such flag. */
export const CONFIG_PLAIN = dc('config --format json', FILE);

export const ctx = (): ToolContext => ({
  sessionId: 'sess1',
  sessionKey: 'goal:g1:1',
  platform: 'test',
  workingDir: '/work',
  currentTurn: 0,
  messageCount: 0,
  abortSignal: new AbortController().signal,
  emit: () => undefined,
  resultBudgetChars: 80_000,
});

export interface Row {
  id: string;
  input: DeployRecordInput;
  state: 'intent' | 'done' | 'failed' | 'undone';
  result?: unknown;
}

/** One row per key; a repeat key is `skip`; the row is an `intent` while the effect runs. */
export function fakeDeployLedger() {
  const rows: Row[] = [];
  const stateAtEffect: Array<Row['state']> = [];
  const ledger: DeployLedgerPort = {
    async run(input, effect) {
      const dup = rows.find((r) => r.input.idempotencyKey === input.idempotencyKey);
      if (dup) return { status: 'skip', action: { id: dup.id } };
      const row: Row = { id: `act${rows.length + 1}`, input, state: 'intent' };
      rows.push(row);
      stateAtEffect.push(row.state);
      const out = await effect();
      row.state = out.state ?? 'done';
      if (out.result !== undefined) row.result = out.result;
      return { status: 'ran', action: { id: row.id } };
    },
    actions(missionId): DeployActionRow[] {
      return rows
        .filter((r) => r.input.missionId === missionId)
        .map((r) => ({
          id: r.id,
          missionId: r.input.missionId,
          actionClass: r.input.class,
          target: r.input.target,
          state: r.state,
          parentActionId: r.input.parentActionId ?? null,
          undoRecipeJson:
            r.input.undoRecipe === undefined ? null : JSON.stringify(r.input.undoRecipe),
        }));
    },
  };
  return { ledger, rows, stateAtEffect };
}

export interface Container {
  id: string;
  service: string;
  ref: string;
  image: string;
  /** The `com.docker.compose.project` label; the mission's own project when unset. */
  project?: string;
}
export interface DockerWorld {
  containers?: Container[];
  /** What `config --format json` answers; `OK_RESOLVED` when unset. Tests may reassign it. */
  resolved?: unknown;
  /** Runs when `config` is called, after its answer is taken (a swap between check and `up`). */
  onConfig?: () => void;
  failConfig?: boolean;
  /** A CLI with no `config --no-env-resolution` (compose 2.29): it answers `unknown flag`. */
  oldCompose?: boolean;
  failUp?: boolean;
  failTag?: boolean;
  failPs?: boolean;
  /** `docker image inspect <ref>`: the image id a tag points at now. */
  tags?: Record<string, string>;
  /** `realpath`: where a path really is; itself when unset, `null` for "does not exist". */
  links?: Record<string, string | null>;
}
export const IMG_A = `sha256:${'a'.repeat(64)}`;
export const IMG_B = `sha256:${'b'.repeat(64)}`;
export const IMG_C = `sha256:${'c'.repeat(64)}`;
export const PREV: Container = { id: 'a1b2c3d4e5f6', service: 'web', ref: 'app:1', image: IMG_A };

export interface DockerCall {
  /** Which port the call went through: `box` is `composeConfigExec`, `host` is `dockerHostExec`. */
  port: 'box' | 'host';
  args: string[];
  cwd: string;
  key: string;
  missionId: string;
  env: Record<string, string>;
  stdin?: string;
}

/**
 * A fake `docker`: answers config/ps/inspect from `world`, records every argv and stdin and the port
 * it came through. The box port answers only `config` and the host port everything but `config`, so
 * a call on the wrong port fails the test that makes it.
 */
export function fakeDocker(world: DockerWorld = {}) {
  const calls: DockerCall[] = [];
  const answer = (args: readonly string[]): DockerExecResult => {
    const ok = { code: 0, stdout: '', stderr: '' };
    if (args[0] === 'compose') {
      const sub = args[9];
      if (sub === 'config') {
        if (world.oldCompose && args.includes('--no-env-resolution')) {
          return { code: 1, stdout: '', stderr: 'unknown flag: --no-env-resolution' };
        }
        if (world.failConfig) return { code: 15, stdout: '', stderr: 'validating: bad' };
        const stdout = JSON.stringify(world.resolved ?? OK_RESOLVED, null, 2);
        world.onConfig?.();
        return { ...ok, stdout };
      }
      if (sub === 'ps') {
        if (world.failPs) return { code: 1, stdout: '', stderr: 'no docker' };
        return { ...ok, stdout: (world.containers ?? []).map((c) => c.id).join('\n') };
      }
      if (sub === 'up') return world.failUp ? { code: 1, stdout: '', stderr: 'port busy' } : ok;
      return ok;
    }
    if (args[0] === 'inspect') {
      const fmt = args[2];
      if (fmt !== INSPECT_FORMAT) return { code: 1, stdout: '', stderr: 'bad format' };
      const ids = args.slice(3);
      const lines = (world.containers ?? [])
        .filter((c) => ids.includes(c.id))
        .map((c) => `${c.project ?? PROJECT}\t${c.service}\t${c.ref}\t${c.image}`);
      return { ...ok, stdout: lines.join('\n') };
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const id = world.tags?.[args[4] ?? ''];
      return id === undefined
        ? { code: 1, stdout: '', stderr: 'no such image' }
        : { ...ok, stdout: `${id}\n` };
    }
    if (args[0] === 'tag')
      return world.failTag ? { code: 1, stdout: '', stderr: 'no such image' } : ok;
    return { code: 127, stdout: '', stderr: 'unexpected' };
  };
  const via =
    (port: DockerCall['port']) =>
    async (args: readonly string[], opts: DockerExecOptions): Promise<DockerExecResult> => {
      calls.push({
        port,
        args: [...args],
        cwd: opts.cwd,
        key: opts.workspaceKey,
        missionId: opts.missionId,
        env: { ...opts.env },
        ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      });
      const isConfig = args[0] === 'compose' && args[9] === 'config';
      if (isConfig !== (port === 'box')) {
        return { code: 126, stdout: '', stderr: `wrong_port: ${args[0]} ${args[9] ?? ''}` };
      }
      return answer(args);
    };
  const composeConfigExec: ComposeConfigExec = via('box');
  const dockerHostExec: DockerHostExec = via('host');
  const cmds = () => calls.map((c) => c.args.join(' '));
  return { composeConfigExec, dockerHostExec, calls, cmds };
}

export interface SetupOpts {
  level?: number;
  world?: DockerWorld;
  files?: Record<string, string>;
  remote?: RemoteDeployPort | null;
  canary?: CanaryPort;
  budget?: DeployBudgetPort;
  /** Overrides of what `workspaceOf` answers (`egressBlocked` is `false` unless set). */
  ws?: { egressBlocked?: boolean };
}

export function deploySetup(o: SetupOpts = {}) {
  const l = fakeDeployLedger();
  const world: DockerWorld = o.world ?? {};
  const docker = fakeDocker(world);
  const files: Record<string, string> = { [`${ROOT}/${COMPOSE}`]: OK_COMPOSE, ...o.files };
  const remote = o.remote ?? null;
  const deps: DeployDeps = {
    ledger: l.ledger,
    resolveMission: () => ({ missionId: 'm1', goalId: 'g1' }),
    levelOf: async () => o.level ?? 3,
    composeConfigExec: docker.composeConfigExec,
    dockerHostExec: docker.dockerHostExec,
    workspaceOf: () => ({ root: ROOT, key: 'goal:g1', egressBlocked: false, ...o.ws }),
    readFile: async (path) => files[path] ?? null,
    realpath: async (path) =>
      (world.links && path in world.links ? world.links[path] : path) ?? null,
    ...(remote !== null ? { remote: () => remote } : {}),
    ...(o.canary ? { canary: o.canary } : {}),
    ...(o.budget ? { budget: o.budget } : {}),
  };
  return {
    ...l,
    ...docker,
    world,
    files,
    deps,
    deploy: createDeployTool(deps),
    rollback: createRollbackTool(deps),
  };
}

export const LOCAL_ARGS = { target: 'local', compose: COMPOSE, port: PORT };
