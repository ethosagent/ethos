// @ethosagent/execution-fly-machines — the Fly Machines sandbox provider (plan 08 Task 2.5).
//
// A thin `SandboxProvider` over the Machines REST API through an INJECTED `fetch` (no SDK, never
// the global fetch). It only creates, runs in, suspends/stops, starts and deletes machines;
// lifecycle policy, the ledger, reapers, per-exec secrets and their scrub stay in
// `@ethosagent/execution-sandbox`, whose `SandboxLifecycleManager` is the only caller of these
// methods.
//
// Credentials: the API token is read from the vault at `execution/fly-machines/api_token` and
// passed to the client explicitly. `isAvailable()` is that vault presence check plus the `app`
// key, and never dials Fly. This package reads no host env (`__tests__/no-process-env.test.ts`).
//
// Shape of a box: one machine plus one volume mounted at `SANDBOX_WORKSPACE_ROOT`. The volume is
// what survives every hibernate and a cold boot; `destroy` deletes both.

import { randomUUID } from 'node:crypto';
import {
  acceptsUnfilteredEgress,
  callbackStreamToChunks,
  callWith,
  cappedSink,
  createdAtOrNow,
  matchesTags,
  memoizeUntilReject,
  SANDBOX_WORKSPACE_ROOT,
  UNFILTERED_EGRESS_WARNING,
} from '@ethosagent/execution-sandbox';
import type {
  HibernateMode,
  SandboxHandle,
  SandboxProvider,
  SandboxProviderFactory,
} from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';
import { createFlyClient } from './client';
import type { FetchLike, FlyClientFactory, FlyClientLike } from './client-like';
import {
  assertEgress,
  BOOT_ID_KEY,
  DEFAULT_VOLUME_GB,
  EXEC_MAX_TIMEOUT_SEC,
  FlyApiError,
  flyCapabilities,
  isGone,
  machineBodyFor,
  portState,
  regionFor,
  SUSPEND_MAX_MEMORY_MB,
  toProviderError,
} from './map';
import {
  ExecResponseSchema,
  type FlyMachine,
  LeaseResponseSchema,
  MachineSchema,
  narrow,
  VolumeSchema,
} from './schemas';

export { createFlyClient, FLY_API_BASE } from './client';
export type {
  FetchLike,
  FetchResponseLike,
  FlyClientFactory,
  FlyClientLike,
  FlyConnection,
} from './client-like';
export {
  DEFAULT_IMAGE as FLY_DEFAULT_IMAGE,
  DEFAULT_VOLUME_GB as FLY_DEFAULT_VOLUME_GB,
  flyCapabilities,
} from './map';

export const PROVIDER_NAME = 'fly-machines';
/** The vault ref of the API token (`execution/<provider>/<snake_field>`, plan 08 O5). */
export const FLY_API_TOKEN_REF = 'execution/fly-machines/api_token';

/**
 * What the integrator reads before wiring this adapter. `offeredInSettings` stays false until
 * the Task 2.5 Step 4 live exec spike (`__tests__/live.e2e.ts`) has been run.
 */
export const FLY_MACHINES_MANIFEST = {
  name: PROVIDER_NAME,
  offeredInSettings: false,
  secretRefs: { apiToken: FLY_API_TOKEN_REF },
  configKeys: ['app', 'region', 'volumeSizeGb', 'image', 'acceptUnfilteredEgress'],
} as const;

/** Never run against a real Fly account (the Step 4 live exec spike is pending): Settings shows a badge. */
export const FLY_MACHINES_LIVE_VERIFIED = false;

type FactoryCtx = Parameters<SandboxProviderFactory>[0];

export type FlyMachinesDeps =
  | { fetch: FetchLike; client?: FlyClientFactory }
  | { client: FlyClientFactory; fetch?: FetchLike };

const STATE_WAIT_SEC = 60;
const LEASE_TTL_SEC = 120;
const VOLUME_NAME_RE = /^[a-z0-9_]{1,30}$/;

/** `execution.sandbox.providers.fly-machines.*` after validation, or why it is unusable. */
function readSettings(
  config: FactoryCtx['config'],
):
  | { ok: true; app: string; region?: string; image?: string; volumeGb: number }
  | { ok: false; why: string } {
  const app = config.app?.trim();
  if (!app) return { ok: false, why: 'set execution.sandbox.providers.fly-machines.app' };
  let volumeGb = DEFAULT_VOLUME_GB;
  if (config.volumeSizeGb !== undefined && config.volumeSizeGb !== '') {
    const n = Number(config.volumeSizeGb);
    if (!Number.isInteger(n) || n < 1 || n > 500) {
      return {
        ok: false,
        why: 'execution.sandbox.providers.fly-machines.volumeSizeGb must be an integer from 1 to 500',
      };
    }
    volumeGb = n;
  }
  return {
    ok: true,
    app,
    volumeGb,
    ...(config.region ? { region: config.region } : {}),
    ...(config.image ? { image: config.image } : {}),
  };
}

/**
 * Build the provider from `execution.sandbox.providers.fly-machines.*` (minus the token) and the
 * vault. `deps.fetch` is the transport (required: the adapter never reaches for a global one);
 * `deps.client` replaces the REST client so tests inject a mock and `pnpm test` stays offline.
 */
export function createFlyMachinesSandboxProvider(
  ctx: FactoryCtx,
  deps: FlyMachinesDeps,
): SandboxProvider {
  const settings = readSettings(ctx.config);
  const acceptUnfilteredEgress = acceptsUnfilteredEgress(ctx.config);
  const capabilities = flyCapabilities();
  const makeClient: FlyClientFactory = deps.client ?? createFlyClient;

  const token = async (): Promise<string | null> =>
    (await ctx.secrets.get(FLY_API_TOKEN_REF)) || null;

  const clientNow = memoizeUntilReject(async (): Promise<FlyClientLike> => {
    if (!settings.ok) throw new SandboxProviderError('unavailable', false, settings.why);
    const key = await token();
    if (!key) {
      throw new SandboxProviderError(
        'auth',
        false,
        'no Fly API token: set execution.sandbox.providers.fly-machines.apiToken (stored at execution/fly-machines/api_token)',
      );
    }
    const fetchImpl = deps.fetch;
    if (!fetchImpl && !deps.client) {
      throw new SandboxProviderError('unavailable', false, 'no fetch was injected');
    }
    return makeClient({
      token: key,
      app: settings.app,
      fetch:
        fetchImpl ??
        (() => {
          throw new SandboxProviderError('unavailable', false, 'no fetch was injected');
        }),
    });
  });

  /** One REST call, its failure mapped to the port's typed error. */
  const call = callWith(clientNow, toProviderError);

  /**
   * Fly cannot filter egress: every plan is refused unless the operator opted in
   * (`assertEgress`), checked on create AND restore, so removing the opt-in stops a box made
   * under it from coming back. Pinned by `__tests__/index.test.ts`.
   */
  const admitEgress = (egress: Parameters<typeof assertEgress>[0]): void => {
    assertEgress(egress, acceptUnfilteredEgress);
    ctx.logger.warn(`fly-machines: ${UNFILTERED_EGRESS_WARNING}`, { requested: egress.mode });
  };

  const getMachine = async (id: string): Promise<FlyMachine> =>
    narrow(MachineSchema, await call((c) => c.getMachine(id)), 'machine');

  /** Hold a lease while mutating one machine; a held lease (409) is a retryable `busy`. */
  const withLease = async <T>(id: string, fn: (nonce: string) => Promise<T>): Promise<T> => {
    const lease = narrow(
      LeaseResponseSchema,
      await call((c) => c.acquireLease(id, { ttlSec: LEASE_TTL_SEC })),
      'lease',
    );
    const nonce = lease.data.nonce;
    try {
      return await fn(nonce);
    } finally {
      await call((c) => c.releaseLease(id, nonce)).catch((err: unknown) => {
        ctx.logger.warn('fly-machines: lease release failed (it expires on its own)', {
          machineId: id,
          error: String(err),
        });
      });
    }
  };

  const waitFor = (
    id: string,
    state: 'started' | 'stopped' | 'suspended' | 'destroyed' | 'settled',
    m?: FlyMachine,
  ) =>
    call((c) =>
      c.waitMachine(id, {
        state,
        timeoutSec: STATE_WAIT_SEC,
        ...(state === 'stopped' && m?.instance_id ? { instanceId: m.instance_id } : {}),
      }),
    );

  /** A stop, for a filesystem hibernate or the fallback after a failed suspend. `m` is the machine as read before it. */
  const stopAndWait = async (id: string, nonce: string, m: FlyMachine): Promise<void> => {
    await call((c) => c.stopMachine(id, nonce));
    await waitFor(id, 'stopped', m);
  };

  const deleteVolumeQuietly = async (volumeId: string): Promise<void> => {
    try {
      await call((c) => c.deleteVolume(volumeId));
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  };

  return {
    capabilities,

    async isAvailable() {
      return settings.ok && (await token()) !== null;
    },

    async create(spec, signal) {
      if (!settings.ok) throw new SandboxProviderError('unavailable', false, settings.why);
      admitEgress(spec.egress);
      if (spec.fromSnapshot !== undefined) {
        throw new SandboxProviderError('unsupported', false, 'Fly Machines has no seed snapshots');
      }
      const region = regionFor(spec, settings.region);
      const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
      const volumeName = `ethos_${suffix}`;
      if (!VOLUME_NAME_RE.test(volumeName)) {
        throw new SandboxProviderError('unknown', false, 'generated volume name is invalid');
      }
      signal?.throwIfAborted();
      const vol = narrow(
        VolumeSchema,
        await call((c) =>
          c.createVolume({
            name: volumeName,
            size_gb: settings.volumeGb,
            ...(region !== undefined ? { region } : {}),
          }),
        ),
        'volume',
      );
      let machine: FlyMachine | undefined;
      try {
        machine = narrow(
          MachineSchema,
          await call((c) =>
            c.createMachine(
              machineBodyFor(
                spec,
                {
                  ...(settings.image ? { image: settings.image } : {}),
                  ...(region !== undefined ? { region } : {}),
                },
                { machine: `ethos-${suffix}`, volumeId: vol.id, mountPath: SANDBOX_WORKSPACE_ROOT },
              ),
            ),
          ),
          'machine',
        );
        await waitFor(machine.id, 'started');
      } catch (err) {
        // The manager never learns the id of a box that failed to come up: remove both parts.
        if (machine) {
          const id = machine.id;
          await call((c) => c.deleteMachine(id, { force: true })).catch((e: unknown) =>
            ctx.logger.warn('fly-machines: cleanup of a failed machine failed', {
              id,
              error: String(e),
            }),
          );
          await waitFor(id, 'destroyed').catch(() => undefined);
        }
        await deleteVolumeQuietly(vol.id).catch((e: unknown) =>
          ctx.logger.warn('fly-machines: cleanup of a failed volume failed', {
            volumeId: vol.id,
            error: String(e),
          }),
        );
        throw err;
      }
      const placed = machine.region ?? region;
      return { providerId: machine.id, ...(placed !== undefined ? { region: placed } : {}) };
    },

    exec(h, cmd, o) {
      return callbackStreamToChunks(async (full) => {
        // The whole output arrives at once: keep at most `EXEC_OUTPUT_CAP` per stream.
        const sink = cappedSink(full);
        const c = await clientNow();
        const raw = await c.exec(h.providerId, {
          cmd,
          cwd: o.cwd ?? SANDBOX_WORKSPACE_ROOT,
          env: { ...o.env },
          ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
          timeoutSec:
            o.timeoutMs !== undefined ? Math.ceil(o.timeoutMs / 1000) : EXEC_MAX_TIMEOUT_SEC,
          ...(o.signal ? { signal: o.signal } : {}),
        });
        const r = narrow(ExecResponseSchema, raw, 'exec response');
        // The endpoint is not streaming: the whole output arrives when the command is done.
        sink.stdout(r.stdout);
        sink.stderr(r.stderr);
        return { exitCode: r.exit_signal !== 0 ? 128 + r.exit_signal : r.exit_code };
      }, toProviderError);
    },

    async hibernate(h, mode: HibernateMode) {
      const id = h.providerId;
      const m = await getMachine(id);
      if (m.state === 'suspended') return { handle: { ...h }, performed: 'memory' as const };
      if (m.state === 'stopped') return { handle: { ...h }, performed: 'filesystem' as const };
      const memoryMb = m.config?.guest?.memory_mb ?? 0;
      // Suspend is "not guaranteed" and needs <= 2 GB: otherwise a stop is the honest result.
      const trySuspend = mode === 'memory' && memoryMb > 0 && memoryMb <= SUSPEND_MAX_MEMORY_MB;
      return withLease(id, async (nonce) => {
        if (trySuspend) {
          try {
            // The boot id survives a snapshot resume and changes on a cold boot: it is how
            // `restore` tells the two apart, since Fly reports no such thing.
            const boot = await call((c) => c.bootId(id)).catch(() => null);
            if (boot) await call((c) => c.setMetadata(id, BOOT_ID_KEY, boot, nonce));
            await call((c) => c.suspendMachine(id, nonce));
            await waitFor(id, 'suspended');
            return { handle: { ...h }, performed: 'memory' as const };
          } catch (err) {
            ctx.logger.warn('fly-machines: suspend failed, stopping instead', {
              machineId: id,
              error: String(err),
            });
          }
        }
        await stopAndWait(id, nonce, m);
        return { handle: { ...h }, performed: 'filesystem' as const };
      });
    },

    async restore(h, spec) {
      // Before anything: an opt-in removed since the box was made refuses the restore.
      admitEgress(spec.egress);
      const id = h.providerId;
      const before = await getMachine(id);
      if (portState(before.state) === 'gone') {
        throw new SandboxProviderError('not_found', false, `Fly machine ${id} is ${before.state}`);
      }
      if (before.state === 'started') return { handle: { ...h }, processesPreserved: true };
      let settled = before;
      if (before.state === 'suspending' || before.state === 'stopping') {
        await waitFor(id, 'settled');
        settled = await getMachine(id);
      }
      const wasSuspended = settled.state === 'suspended';
      await withLease(id, async (nonce) => {
        await call((c) => c.startMachine(id, nonce));
        await waitFor(id, 'started');
      });
      let processesPreserved = false;
      if (wasSuspended) {
        const marker = before.config?.metadata?.[BOOT_ID_KEY];
        const now = marker ? await call((c) => c.bootId(id)).catch(() => null) : null;
        // A cold boot, or an unreadable marker, claims no processes: the silent downgrade.
        processesPreserved = marker !== undefined && now !== null && now === marker;
        if (!processesPreserved) {
          ctx.logger.warn('fly-machines: resumed without its memory snapshot (cold boot)', {
            machineId: id,
          });
        }
      }
      return { handle: { ...h }, processesPreserved };
    },

    async destroy(h: SandboxHandle) {
      const id = h.providerId;
      let volumeId: string | undefined;
      try {
        volumeId = (await getMachine(id)).config?.mounts?.[0]?.volume;
        await call((c) => c.deleteMachine(id, { force: true }));
        await waitFor(id, 'destroyed').catch((err: unknown) => {
          if (!isGone(err)) throw err;
        });
      } catch (err) {
        if (!isGone(err)) throw err;
      }
      if (volumeId === undefined) {
        // The machine was already gone: find a volume it still owns, if the API says so.
        const vols = await call((c) => c.listVolumes()).catch(() => []);
        for (const v of vols) {
          const parsed = VolumeSchema.safeParse(v);
          if (parsed.success && parsed.data.attached_machine_id === id) volumeId = parsed.data.id;
        }
      }
      if (volumeId !== undefined) await deleteVolumeQuietly(volumeId);
    },

    async status(h) {
      try {
        return portState((await getMachine(h.providerId)).state);
      } catch (err) {
        if (isGone(err)) return 'gone';
        throw err;
      }
    },

    async list(tags) {
      const raw = await call((c) => c.listMachines({ metadata: { ...tags } }));
      const out: Awaited<ReturnType<SandboxProvider['list']>> = [];
      for (const r of raw) {
        const m = narrow(MachineSchema, r, 'machine list entry');
        const meta = m.config?.metadata ?? {};
        // Filtered again (`matchesTags`): the orphan reaper destroys what this returns.
        if (!matchesTags(meta, tags)) continue;
        const state = portState(m.state);
        if (state === 'gone') continue;
        const { [BOOT_ID_KEY]: _internal, ...visible } = meta;
        out.push({
          handle: { providerId: m.id, ...(m.region ? { region: m.region } : {}) },
          tags: visible,
          state,
          // An unreadable creation time counts as now: the reaper's age grace then spares it.
          createdAt: createdAtOrNow(
            m.created_at ? Date.parse(m.created_at) : undefined,
            Date.now(),
          ),
        });
      }
      return out;
    },

    readFile: (h, path) => call((c) => c.readFile(h.providerId, abs(path))),
    writeFile: (h, path, data) => call((c) => c.writeFile(h.providerId, abs(path), data)),
  };
}

/** A relative file path means the workspace, as everywhere else in the sandbox layer. */
function abs(path: string): string {
  return path.startsWith('/') ? path : `${SANDBOX_WORKSPACE_ROOT}/${path}`;
}

/** A `SandboxProviderFactory` bound to one injected `fetch`, for the registry. */
export function flyMachinesProviderFactory(deps: FlyMachinesDeps): SandboxProviderFactory {
  return (ctx) => createFlyMachinesSandboxProvider(ctx, deps);
}

export { FlyApiError };
