// @ethosagent/execution-docker-box: the `docker` sandbox provider. Persistent boxes on the
// owner's own Docker daemon, driven through the `docker` CLI (no socket client, no SDK).
//
// Shape of a box: one long-lived container (`sleep infinity` under `--init`), named
// `ethos-box-<32 hex>` and labelled `ethos.sandbox=managed` plus the spec's tags. Its writable
// layer is the workspace: a `docker stop` (hibernate) and `docker start` (restore) keep it.
// Lifecycle policy, the ledger, reapers and per-exec secrets stay in `@ethosagent/execution-sandbox`,
// whose `SandboxLifecycleManager` is the only caller of these methods.
//
// Guarantees and the test that pins each (`__tests__/provider.test.ts` unless noted):
// - No host mount except the owner's vetted `workspace.folder` (G-MSN-WSFOLDER: one `--mount` at
//   /workspace/repo, the box's git dir stays outside it), no docker socket, no `--privileged`, no
//   `--cap-add`: "never mounts anything" (no folder) and "workspace folder mount" (one folder).
// - `--cap-drop ALL` and `no-new-privileges`, memory, swap, cpu and pids limits: the cases of that name.
// - Egress block is `--network none`; the bridge only for the owner opt-in plan (`ownerOpenEgress`, set when
//   `ownerOpenNetwork` answers true: G-MSN-WSNET, `__tests__/workspace-network.test.ts`). Every other open
//   plan, allow-lists and deny entries are refused: "maps egress block to network none ...", "refuses egress ...".
// - Every argv is an array with no shell; a caller string is one argv word: "passes cwd, per-call
//   env and stdin ...", "writeFile ... never in the script"; refusals in `__tests__/abuse.test.ts`.
// - Only containers labelled `ethos.sandbox=managed` are exec'd in, listed, stopped or removed:
//   "refuses a box that is not ours", "destroy refuses a container that carries no Ethos label",
//   "drops a row that lacks ... the managed label".
// Limitations: the image is Docker's to pull (the digest rule is `requireDigest`, a constructor
// dep with no config key yet); a timeout or abort kills the in-box processes only on a best-effort
// basis (`killExecArgs`: needs `tr` and `grep` in the image); per-exec env values are in argv, visible
// to `ps` on this host while the call runs.

import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import {
  callbackStreamToChunks,
  createdAtOrNow,
  ensureWorkspaceRoot,
  explicitTemplate,
  matchesTags,
  ownerOpenEgress,
  SANDBOX_WORKSPACE_ROOT,
} from '@ethosagent/execution-sandbox';
import type {
  HibernateMode,
  SandboxCapabilities,
  SandboxHandle,
  SandboxProvider,
  SandboxProviderFactory,
  SandboxSpec,
} from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';
import { z } from 'zod';
import {
  assertAbsolutePath,
  assertBoxId,
  assertContainerId,
  assertTags,
  BOX_REPO_DIR,
  boxName,
  DEFAULT_IMAGE,
  execArgs,
  inspectArgs,
  killExecArgs,
  MANAGED_LABEL,
  MANAGED_VALUE,
  mountsArgs,
  networkModeArgs,
  runArgs,
  STOP_GRACE_SEC,
  WRITE_SCRIPT,
} from './args';
import {
  createDockerRun,
  type DockerRun,
  DockerRunError,
  type DockerRunResult,
  hostEnvFor,
} from './cli';

export type { DockerRun, DockerRunOpts, DockerRunResult } from './cli';
export { createDockerRun, DockerRunError, hostEnvFor } from './cli';

export const PROVIDER_NAME = 'docker';
export const DOCKER_BOX_DEFAULT_IMAGE = DEFAULT_IMAGE;

/** Never run against a real daemon by CI; the opt-in live test (`__tests__/provider.docker.test.ts`) is the check. */
export const DOCKER_BOX_LIVE_VERIFIED = false;

export const DOCKER_BOX_CAPABILITIES: SandboxCapabilities = {
  provider: PROVIDER_NAME,
  hibernate: 'filesystem',
  resumeIdentity: 'same',
  snapshotTtlMs: null,
  snapshot: false,
  egress: 'onoff',
  egressLive: false,
  stdin: true,
  ports: 'none',
  fork: false,
  gpu: false,
  regions: 'unpinnable',
  selfHosted: true,
  maxSessionMs: null,
  idleBackstop: 'none',
  credentialProxy: false,
};

export interface DockerBoxDeps {
  /** Replaces the process runner (tests). */
  run?: DockerRun;
  /** Replaces the id generator (tests). */
  newId?: () => string;
  /** Refuse any image not pinned `name@sha256:<64 hex>`. */
  requireDigest?: boolean;
  /**
   * The ONE host folder a box may mount (G-MSN-WSFOLDER), asked for each `create`: wiring answers with the
   * mission's vetted workspace folder (`createMissionWorkspaceMounts`, which vets again at this moment and
   * returns the realpath), `undefined` for a box with no folder. A throw refuses the create before any docker
   * process. The path is re-checked for docker syntax here (`assertMountSource`).
   */
  workspaceMount?: (
    spec: SandboxSpec,
    o?: { claim: boolean },
  ) => Promise<{ hostPath: string } | undefined> | { hostPath: string } | undefined;
  /**
   * G-MSN-WSNET: whether the owner opted this box into the default network, asked for each `create`. Wiring
   * answers `true` only for a mission goal box whose charter does not say `workspace.network: none`. `true`
   * replaces the spec's plan with `ownerOpenEgress()` (the bridge; the metadata floor is NOT enforced). A throw
   * refuses the create before any docker process. A restore asks again and refuses a bridged box when the answer
   * is now false (the normal path recreates it closed); a running box keeps its network until it stops
   * (`__tests__/restore-network.test.ts`).
   */
  ownerOpenNetwork?: (spec: SandboxSpec) => Promise<boolean> | boolean;
}

export { BOX_GIT_DIR, BOX_REPO_DIR } from './args';

const CALL_TIMEOUT_MS = 60_000;
/** Creating may pull an image. */
const CREATE_TIMEOUT_MS = 10 * 60_000;

const InspectRow = z.object({
  Name: z.string(),
  Created: z.string(),
  State: z.object({ Status: z.string() }),
  Config: z.object({ Labels: z.record(z.string(), z.string()).nullable() }),
});

const MountsRow = z.array(
  z.object({ Type: z.string(), Source: z.string(), Destination: z.string() }),
);

const tail = (s: string): string => s.trim().slice(-500);

/** A failed docker call as the port's typed error. */
function failure(r: DockerRunResult, what: string): SandboxProviderError {
  const text = r.stderr;
  if (
    /Cannot connect to the Docker daemon|error during connect|Is the docker daemon running/i.test(
      text,
    )
  ) {
    return new SandboxProviderError(
      'unavailable',
      true,
      `docker daemon is not reachable: ${tail(text)}`,
    );
  }
  if (/No such (container|object)/i.test(text)) {
    return new SandboxProviderError('not_found', false, `${what}: ${tail(text)}`);
  }
  if (/no space left|cannot allocate memory/i.test(text)) {
    return new SandboxProviderError('quota', false, `${what}: ${tail(text)}`);
  }
  return new SandboxProviderError(
    'unknown',
    false,
    `${what} failed (exit ${r.exitCode}): ${tail(text)}`,
  );
}

export function createDockerBoxProvider(
  ctx: Parameters<SandboxProviderFactory>[0],
  deps: DockerBoxDeps = {},
): SandboxProvider {
  const run = deps.run ?? createDockerRun({ env: hostEnvFor(process.env) });
  const newId = deps.newId ?? (() => randomUUID().replaceAll('-', ''));
  const requireDigest = deps.requireDigest === true;
  /** Boxes whose label this instance already checked. */
  const verified = new Set<string>();

  const call = async (
    args: readonly string[],
    opts: Parameters<DockerRun>[1] = {},
  ): Promise<DockerRunResult> => {
    try {
      return await run(args, { timeoutMs: CALL_TIMEOUT_MS, ...opts });
    } catch (err) {
      if (err instanceof DockerRunError) {
        const code = err.reason === 'spawn' ? 'unavailable' : 'unknown';
        throw new SandboxProviderError(code, err.reason === 'spawn', err.message);
      }
      throw err;
    }
  };

  /** `null` when the container does not exist. */
  const inspectState = async (
    name: string,
  ): Promise<{ state: string; managed: boolean } | null> => {
    const r = await call(inspectArgs(name));
    if (r.exitCode !== 0) {
      if (/No such (container|object)/i.test(r.stderr)) return null;
      throw failure(r, 'docker inspect');
    }
    const [state = '', label = ''] = r.stdout.toString('utf8').trim().split('|');
    return { state, managed: label === MANAGED_VALUE };
  };

  /** The container name for `h`, once it is known to exist and carry the Ethos label. */
  const owned = async (h: SandboxHandle): Promise<string> => {
    const name = assertBoxId(h.providerId);
    if (verified.has(name)) return name;
    const s = await inspectState(name);
    if (!s) throw new SandboxProviderError('not_found', false, `box ${name} does not exist`);
    if (!s.managed) {
      throw new SandboxProviderError(
        'unknown',
        false,
        `${name} is not an Ethos box (no ${MANAGED_LABEL} label)`,
      );
    }
    verified.add(name);
    return name;
  };

  const destroy = async (h: SandboxHandle): Promise<void> => {
    const name = assertBoxId(h.providerId);
    const s = await inspectState(name);
    verified.delete(name);
    if (!s) return;
    if (!s.managed) {
      throw new SandboxProviderError(
        'unknown',
        false,
        `${name} is not an Ethos box (no ${MANAGED_LABEL} label)`,
      );
    }
    const r = await call(['rm', '-f', '-v', name], { timeoutMs: 120_000 });
    if (r.exitCode !== 0 && !/No such (container|object)/i.test(r.stderr))
      throw failure(r, 'docker rm');
  };

  return {
    capabilities: DOCKER_BOX_CAPABILITIES,

    async isAvailable() {
      try {
        const r = await run(['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 5_000 });
        // `docker info --format` exits 0 with an empty server version when the daemon is down.
        return r.exitCode === 0 && r.stdout.toString('utf8').trim() !== '';
      } catch {
        return false;
      }
    },

    async create(spec: SandboxSpec, signal?: AbortSignal): Promise<SandboxHandle> {
      if (spec.region !== undefined) {
        throw new SandboxProviderError(
          'region',
          false,
          'a local docker daemon has no regions to pin',
        );
      }
      const name = boxName(newId());
      const image = explicitTemplate(spec) ?? DEFAULT_IMAGE;
      let mount: { hostPath: string } | undefined;
      try {
        mount = await deps.workspaceMount?.(spec);
      } catch (err) {
        throw new SandboxProviderError(
          'unknown',
          false,
          `workspace folder refused: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      let boxSpec = spec;
      try {
        if (await deps.ownerOpenNetwork?.(spec)) boxSpec = { ...spec, egress: ownerOpenEgress() };
      } catch (err) {
        throw new SandboxProviderError(
          'unknown',
          false,
          `workspace network refused: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const args = runArgs({
        name,
        image,
        spec: boxSpec,
        requireDigest,
        ...(mount ? { mountSource: mount.hostPath } : {}),
      });
      const r = await call(args, { timeoutMs: CREATE_TIMEOUT_MS, ...(signal ? { signal } : {}) });
      if (r.exitCode !== 0) throw failure(r, 'docker run');
      verified.add(name);
      await ensureWorkspaceRoot({
        run: async (command) => {
          void command;
          const m = await call(['exec', name, 'mkdir', '-p', SANDBOX_WORKSPACE_ROOT]);
          return { exitCode: m.exitCode };
        },
        cleanup: () => destroy({ providerId: name }),
        logger: ctx.logger,
        cleanupLabel: 'docker: rm',
        ids: { name },
        toError: (err) =>
          err instanceof SandboxProviderError
            ? err
            : new SandboxProviderError(
                'unknown',
                false,
                `could not make ${SANDBOX_WORKSPACE_ROOT}: ${String(err)}`,
              ),
      });
      return { providerId: name };
    },

    exec(h, cmd, o) {
      return callbackStreamToChunks(async (sink) => {
        const execId = newId();
        const name = assertBoxId(h.providerId);
        const args = execArgs({
          name,
          cmd,
          ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
          env: o.env,
          stdin: o.stdin !== undefined,
          execId,
        });
        await owned(h);
        const out = new StringDecoder('utf8');
        const err = new StringDecoder('utf8');
        try {
          const r = await run(args, {
            ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
            ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
            ...(o.signal ? { signal: o.signal } : {}),
            onStdout: (b) => {
              const s = out.write(b);
              if (s !== '') sink.stdout(s);
            },
            onStderr: (b) => {
              const s = err.write(b);
              if (s !== '') sink.stderr(s);
            },
          });
          const outRest = out.end();
          const errRest = err.end();
          if (outRest !== '') sink.stdout(outRest);
          if (errRest !== '') sink.stderr(errRest);
          return { exitCode: r.exitCode };
        } catch (e) {
          if (!(e instanceof DockerRunError)) throw e;
          if (e.reason === 'timeout' || e.reason === 'abort') {
            // The docker client is gone; the command inside the box is not. Best effort.
            await run(killExecArgs(name, execId), { timeoutMs: 5_000 }).catch(() => undefined);
          }
          throw new SandboxProviderError(
            e.reason === 'spawn' ? 'unavailable' : 'unknown',
            e.reason === 'spawn',
            e.message,
          );
        }
      });
    },

    async hibernate(h, _mode: HibernateMode) {
      const name = await owned(h);
      const r = await call(['stop', '-t', STOP_GRACE_SEC, name], { timeoutMs: 120_000 });
      if (r.exitCode !== 0) throw failure(r, 'docker stop');
      return { handle: h, performed: 'filesystem' as const };
    },

    async restore(h, spec) {
      const name = await owned(h);
      // `docker start` re-binds whatever the box was created with (review 6 M2): vet again (no claim) and
      // compare with the box's own bind source before it starts. Pinned by __tests__/restore-mount.test.ts.
      if (deps.workspaceMount !== undefined) {
        const refuse = (why: string) =>
          new SandboxProviderError('unknown', false, `restore refused: ${why}`);
        let want: { hostPath: string } | undefined;
        try {
          want = await deps.workspaceMount(spec, { claim: false });
        } catch (err) {
          throw refuse(
            `workspace folder refused: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const m = await call(mountsArgs(name));
        if (m.exitCode !== 0) throw failure(m, 'docker inspect (mounts)');
        let json: unknown;
        try {
          json = JSON.parse(m.stdout.toString('utf8').trim() || '[]');
        } catch {
          throw refuse('the box mounts could not be read');
        }
        const parsed = MountsRow.safeParse(json ?? []);
        if (!parsed.success) throw refuse('the box mounts could not be read');
        const bound = parsed.data.filter((x) => x.Destination === BOX_REPO_DIR);
        const same =
          want === undefined
            ? bound.length === 0
            : bound.length === 1 && bound[0]?.Source === want.hostPath;
        if (!same) {
          throw refuse(
            'the box folder does not match the mission workspace folder as vetted now; recreate the box',
          );
        }
      }
      // `docker start` also keeps the network the box was created with (ADR 0017, review M2): ask the owner
      // decision again and refuse a bridged box that is now closed, so the normal path recreates it closed.
      // Pinned by __tests__/restore-network.test.ts.
      if (deps.ownerOpenNetwork !== undefined) {
        const refuse = (why: string) =>
          new SandboxProviderError('unknown', false, `restore refused: ${why}`);
        let open: boolean;
        try {
          open = await deps.ownerOpenNetwork(spec);
        } catch (err) {
          throw refuse(
            `workspace network refused: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (!open) {
          const n = await call(networkModeArgs(name));
          if (n.exitCode !== 0) throw failure(n, 'docker inspect (network)');
          if (n.stdout.toString('utf8').trim() !== 'none') {
            throw refuse(
              'the box network is open but the mission network is now closed; recreate the box',
            );
          }
        }
      }
      const r = await call(['start', name]);
      if (r.exitCode !== 0) throw failure(r, 'docker start');
      return { handle: h, processesPreserved: false };
    },

    destroy,

    async status(h) {
      const name = assertBoxId(h.providerId);
      const s = await inspectState(name);
      if (!s || !s.managed || s.state === 'dead') return 'gone';
      return s.state === 'running' ? 'running' : 'hibernated';
    },

    async list(tags) {
      assertTags(tags);
      const filters = Object.entries({ [MANAGED_LABEL]: MANAGED_VALUE, ...tags }).flatMap(
        ([k, v]) => ['--filter', `label=${k}=${v}`],
      );
      const ps = await call(['ps', '-a', '-q', '--no-trunc', ...filters]);
      if (ps.exitCode !== 0) throw failure(ps, 'docker ps');
      const ids = ps.stdout
        .toString('utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '')
        .map(assertContainerId);
      if (ids.length === 0) return [];
      const info = await call(['inspect', '--format', '{{json .}}', ...ids]);
      if (info.exitCode !== 0) throw failure(info, 'docker inspect');
      const now = Date.now();
      const rows: Awaited<ReturnType<SandboxProvider['list']>> = [];
      for (const line of info.stdout.toString('utf8').split('\n')) {
        if (line.trim() === '') continue;
        const parsed = InspectRow.safeParse(JSON.parse(line));
        if (!parsed.success) continue;
        const { Name, Created, State, Config } = parsed.data;
        const id = Name.replace(/^\//, '');
        const labels = Config.Labels ?? {};
        // The daemon's filter is not trusted: the reaper destroys whatever this returns.
        if (!/^ethos-box-[0-9a-f]{32}$/.test(id)) continue;
        if (labels[MANAGED_LABEL] !== MANAGED_VALUE || !matchesTags(labels, tags)) continue;
        if (State.Status === 'dead') continue;
        const { [MANAGED_LABEL]: _managed, ...own } = labels;
        rows.push({
          handle: { providerId: id },
          tags: own,
          state: State.Status === 'running' ? 'running' : 'hibernated',
          createdAt: createdAtOrNow(Date.parse(Created), now),
        });
      }
      return rows;
    },

    async readFile(h, path) {
      assertAbsolutePath(path, 'path');
      const name = await owned(h);
      const r = await call(['exec', name, 'cat', '--', path]);
      if (r.exitCode !== 0) {
        if (/No such file|not found/i.test(r.stderr)) {
          throw new SandboxProviderError('not_found', false, `no such file: ${path}`);
        }
        throw failure(r, 'read file');
      }
      return new Uint8Array(r.stdout);
    },

    async writeFile(h, path, data) {
      assertAbsolutePath(path, 'path');
      const name = await owned(h);
      const r = await call(['exec', '-i', name, 'sh', '-c', WRITE_SCRIPT, 'sh', path], {
        stdin: data,
      });
      if (r.exitCode !== 0) throw failure(r, 'write file');
    },
  };
}

/** The registered factory: `execution.sandbox.provider: docker`. Needs no credential and no config key. */
export const createDockerBoxSandboxProvider: SandboxProviderFactory = (ctx) =>
  createDockerBoxProvider(ctx);
