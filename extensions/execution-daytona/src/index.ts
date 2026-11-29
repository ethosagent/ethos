// @ethosagent/execution-daytona — the Daytona sandbox provider (plan 08 Task 2.2).
//
// A thin `SandboxProvider` over the v0 client of `@daytona/sdk@2.0.0`. It only creates, runs in,
// stops/pauses, starts and deletes boxes; lifecycle policy, the ledger, reapers, per-exec secrets
// and their scrub stay in `@ethosagent/execution-sandbox`, whose `SandboxLifecycleManager` is the
// only caller of these methods (extensions/execution-sandbox/src/__tests__/single-owner.test.ts).
//
// Credentials: the API key is read from the vault at `execution/daytona/api_key` (where
// `config.update` vaults `execution.sandbox.providers.daytona.apiKey`, `secretRefForConfigKey` in
// packages/config/src/secrets.ts) and passed to the SDK explicitly. `isAvailable()` is that vault
// presence check and never dials Daytona. This package reads no host env
// (`__tests__/no-process-env.test.ts`).

import { randomUUID } from 'node:crypto';
import {
  callbackStreamToChunks,
  callWith,
  cappedSink,
  createdAtOrNow,
  ensureWorkspaceRoot,
  matchesTags,
  memoizeUntilReject,
  SANDBOX_WORKSPACE_ROOT,
} from '@ethosagent/execution-sandbox';
import type { SandboxProvider, SandboxProviderFactory } from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';
import { createDaytonaClient } from './client';
import type { DaytonaClientFactory, DaytonaClientLike } from './client-like';
import {
  createOptsFor,
  DAYTONA_DEFAULT_HIBERNATE,
  daytonaCapabilities,
  isGone,
  minutesFor,
  networkFor,
  pausedState,
  statusOf,
  toProviderError,
  VM_CLASS,
} from './map';
import { narrow, SandboxInfoSchema } from './schemas';

export { createDaytonaClient } from './client';
export type {
  DaytonaClientFactory,
  DaytonaClientLike,
  DaytonaConnection,
  DaytonaCreateOpts,
} from './client-like';
export { DAYTONA_DEFAULT_HIBERNATE, DAYTONA_REGIONS, daytonaCapabilities } from './map';

export const PROVIDER_NAME = 'daytona';
/** Never run against a real Daytona account (no `test:live` run recorded): Settings shows a "not live-verified" badge until it is. */
export const DAYTONA_LIVE_VERIFIED = false;
/** The vault ref of the Daytona API key (`execution/<provider>/<snake_field>`, plan 08 O5). */
export const DAYTONA_API_KEY_REF = 'execution/daytona/api_key';

type FactoryCtx = Parameters<SandboxProviderFactory>[0];

/** `touch` resets Daytona's idle timer at most this often per box (`refreshActivity`). */
export const DAYTONA_REFRESH_EVERY_MS = 60_000;

/**
 * The workspace root in one round trip: as the default user, else through passwordless sudo
 * (the default user may not own `/`), handing it to that user (`$(id -u)` expands outside sudo).
 */
const MKDIR_ROOT = `mkdir -p ${SANDBOX_WORKSPACE_ROOT} || sudo -n sh -c "mkdir -p ${SANDBOX_WORKSPACE_ROOT} && chown $(id -u):$(id -g) ${SANDBOX_WORKSPACE_ROOT}"`;

/**
 * Build the provider from `execution.sandbox.providers.daytona.*` (minus the key) and the vault.
 * `deps.client` replaces the SDK facade; tests inject a mock so `pnpm test` stays offline.
 */
export function createDaytonaSandboxProvider(
  ctx: FactoryCtx,
  deps: { client?: DaytonaClientFactory; now?: () => number } = {},
): SandboxProvider {
  const now = deps.now ?? Date.now;
  const target = ctx.config.target || undefined;
  const hibernate = ctx.config.hibernate || DAYTONA_DEFAULT_HIBERNATE;
  if (hibernate !== 'filesystem' && hibernate !== 'memory') {
    throw new SandboxProviderError(
      'unsupported',
      false,
      `execution.sandbox.providers.daytona.hibernate must be 'filesystem' or 'memory', not '${hibernate}'`,
    );
  }
  const memory = hibernate === 'memory';
  const makeClient = deps.client ?? createDaytonaClient;
  const capabilities = daytonaCapabilities({ memory });
  // The backstop minutes last applied to each box by THIS process, so `touch` re-sends the
  // interval only when the manager's policy moved it.
  const applied = new Map<string, number>();
  // When THIS process last reset each box's idle timer, so `touch` on every exec costs one
  // `refreshActivity` per `DAYTONA_REFRESH_EVERY_MS`, not one per exec.
  const refreshed = new Map<string, number>();

  const apiKey = async (): Promise<string | null> => {
    const key = await ctx.secrets.get(DAYTONA_API_KEY_REF);
    return key ? key : null;
  };
  // Built on first use; a missing key is not kept, so a key set later is picked up.
  const clientNow = memoizeUntilReject(async (): Promise<DaytonaClientLike> => {
    const key = await apiKey();
    if (!key) {
      throw new SandboxProviderError(
        'auth',
        false,
        'no Daytona API key: set execution.sandbox.providers.daytona.apiKey (stored at execution/daytona/api_key)',
      );
    }
    return makeClient({ apiKey: key });
  });
  /** One SDK call, its failure mapped to the port's typed error. */
  const call = callWith(clientNow, toProviderError);
  const infoOf = async (id: string) =>
    narrow(SandboxInfoSchema, await call((c) => c.get(id)), 'sandbox info');

  return {
    capabilities,

    async isAvailable() {
      return (await apiKey()) !== null;
    },

    async create(spec, signal) {
      signal?.throwIfAborted();
      const { opts, egress } = createOptsFor(spec, { ...(target ? { target } : {}), memory });
      if (egress.downgraded) {
        ctx.logger.warn('daytona: egress narrowed to block-all', { reason: egress.downgraded });
      }
      const info = narrow(SandboxInfoSchema, await call((c) => c.create(opts)), 'created sandbox');
      const id = info.id;
      // A stopped or paused box keeps its disk, so a restore never needs the workspace root. A
      // box whose create was aborted is deleted too. Pinned by `__tests__/provider-recorder.test.ts`.
      await ensureWorkspaceRoot({
        command: MKDIR_ROOT,
        run: (cmd) => {
          signal?.throwIfAborted();
          return call((c) =>
            c.run(id, cmd, { envs: {}, onStdout: () => undefined, onStderr: () => undefined }),
          );
        },
        cleanup: () => call((c) => c.delete(id)),
        logger: ctx.logger,
        cleanupLabel: 'daytona: delete',
        ids: { sandboxId: id },
        toError: toProviderError,
      });
      applied.set(id, minutesFor(spec.backstopIdleMs));
      const region = info.target ?? spec.region ?? target;
      return { providerId: id, ...(region !== undefined ? { region } : {}) };
    },

    exec(h, cmd, o) {
      if (o.stdin !== undefined) {
        throw new SandboxProviderError('unsupported', false, 'Daytona exec does not accept stdin');
      }
      return callbackStreamToChunks(async (full) => {
        // `executeCommand` returns the whole output at once: keep at most `EXEC_OUTPUT_CAP`.
        const sink = cappedSink(full);
        const c = await clientNow();
        // No cwd given: the workspace root (`SANDBOX_WORKSPACE_ROOT`), so a goal's relative paths
        // land where the seed clones and `sandbox_inspect` reads, not in the SDK's home directory.
        return c.run(h.providerId, cmd, {
          envs: { ...o.env },
          cwd: o.cwd ?? SANDBOX_WORKSPACE_ROOT,
          ...(o.timeoutMs !== undefined ? { timeoutSeconds: Math.ceil(o.timeoutMs / 1000) } : {}),
          ...(o.signal ? { signal: o.signal } : {}),
          onStdout: (data) => sink.stdout(data),
          onStderr: (data) => sink.stderr(data),
        });
      }, toProviderError);
    },

    async hibernate(h, mode) {
      const info = await infoOf(h.providerId);
      const status = statusOf(info.state);
      if (status === 'gone') {
        throw new SandboxProviderError(
          'not_found',
          false,
          `Daytona sandbox ${h.providerId} is gone`,
        );
      }
      if (status === 'hibernated') {
        // Already parked (a retry after a lost reply): report what it was parked with.
        return { handle: { ...h }, performed: pausedState(info.state) ? 'memory' : 'filesystem' };
      }
      // Pause only when the operator opted in (`hibernate: memory`) and the box is a `linux-vm`,
      // the one class that can; anything else stops with its disk kept and says so (`performed`),
      // which the manager counts as a downgrade. Pinned by the kit case `performed-mode-is-honest`.
      if (mode === 'memory' && memory && info.sandboxClass === VM_CLASS) {
        await call((c) => c.pause(h.providerId));
        return { handle: { ...h }, performed: 'memory' };
      }
      await call((c) => c.stop(h.providerId));
      return { handle: { ...h }, performed: 'filesystem' };
    },

    async restore(h, spec) {
      const info = await infoOf(h.providerId);
      const status = statusOf(info.state);
      if (status === 'gone') {
        throw new SandboxProviderError(
          'not_found',
          false,
          `Daytona sandbox ${h.providerId} is gone`,
        );
      }
      // `start` resumes a paused box and starts a stopped or archived one (api-client
      // sandbox-api.d.ts:455); only the first keeps its processes.
      const wasPaused = pausedState(info.state);
      if (status === 'hibernated') await call((c) => c.start(h.providerId));
      // The same box comes back with the allow list it was created with: the spec's egress may
      // have changed since, so it is re-applied before the manager runs anything in it. A failure
      // refuses the restore (fail closed) and deletes nothing. Pinned by `__tests__/index.test.ts`.
      const egress = networkFor(spec.egress);
      if (egress.downgraded) {
        ctx.logger.warn('daytona: egress narrowed to block-all', { reason: egress.downgraded });
      }
      try {
        await call((c) => c.updateNetworkSettings(h.providerId, egress.opts));
      } catch (err) {
        const e = toProviderError(err);
        throw new SandboxProviderError(
          'unavailable',
          e.retryable,
          `Daytona could not re-apply the egress policy on restore, so the box is not used: ${e.message}`,
        );
      }
      return { handle: { ...h }, processesPreserved: wasPaused };
    },

    async destroy(h) {
      try {
        await call((c) => c.delete(h.providerId));
      } catch (err) {
        if (!isGone(err)) throw err;
      }
      applied.delete(h.providerId);
      refreshed.delete(h.providerId);
    },

    async status(h) {
      let raw: unknown;
      try {
        raw = await call((c) => c.get(h.providerId));
      } catch (err) {
        if (isGone(err)) return 'gone';
        throw err;
      }
      return statusOf(narrow(SandboxInfoSchema, raw, 'sandbox info').state);
    },

    async list(tags) {
      const raw = await call((c) => c.list({ ...tags }));
      return (
        raw
          .map((r) => narrow(SandboxInfoSchema, r, 'sandbox list entry'))
          // Filtered again here: the orphan reaper destroys what this returns, so a server that
          // ignored the label query must never hand it another deployment's box.
          .filter((b) => matchesTags(b.labels, tags))
          .flatMap((b) => {
            const status = statusOf(b.state);
            if (status === 'gone') return [];
            return [
              {
                handle: { providerId: b.id, ...(b.target ? { region: b.target } : {}) },
                tags: { ...b.labels },
                state: status,
                // An unreadable creation time counts as now: the reaper's age grace then spares it.
                createdAt: createdAtOrNow(b.createdAt ? Date.parse(b.createdAt) : undefined, now()),
              },
            ];
          })
      );
    },

    readFile: (h, path) => call((c) => c.readFile(h.providerId, path)),
    writeFile: (h, path, data) => call((c) => c.writeFile(h.providerId, path, data)),

    async touch(h, backstopIdleMs) {
      const minutes = minutesFor(backstopIdleMs);
      if (applied.get(h.providerId) !== minutes) {
        await call((c) => c.setAutoInterval(h.providerId, memory ? 'pause' : 'stop', minutes));
        applied.set(h.providerId, minutes);
      }
      const at = now();
      const last = refreshed.get(h.providerId);
      if (last !== undefined && at - last < DAYTONA_REFRESH_EVERY_MS) return;
      await call((c) => c.refreshActivity(h.providerId));
      refreshed.set(h.providerId, at);
    },

    async snapshot(h, _ttlMs) {
      // Filesystem only (`Sandbox.createSnapshot` captures the filesystem). Daytona keeps a
      // snapshot until it is deleted, so `expiresAt` is null; the port has no delete method.
      const name = `ethos-seed-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
      await call((c) => c.createSnapshot(h.providerId, name));
      return { snapshotRef: name, expiresAt: null };
    },
  };
}
