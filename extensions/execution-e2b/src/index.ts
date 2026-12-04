// @ethosagent/execution-e2b — the E2B sandbox provider (plan 08 Task 1.1).
//
// A thin `SandboxProvider` over the `e2b` SDK. It only creates, runs in,
// pauses, resumes and kills boxes; lifecycle policy, the ledger, reapers,
// per-exec secrets and their scrub stay in `@ethosagent/execution-sandbox`,
// whose `SandboxLifecycleManager` is the only caller of these methods
// (extensions/execution-sandbox/src/__tests__/single-owner.test.ts).
//
// Credentials: the API key is read from the vault at `execution/e2b/api_key`
// (where `config.update` vaults `execution.sandbox.providers.e2b.apiKey`,
// `secretRefForConfigKey` in packages/config/src/secrets.ts) and passed to the
// SDK explicitly. `isAvailable()` is that vault presence check and never dials
// E2B. This package reads no host env (`__tests__/no-process-env.test.ts`).

import {
  callbackStreamToChunks,
  memoizeUntilReject,
  proxyBindError,
  SANDBOX_WORKSPACE_ROOT,
} from '@ethosagent/execution-sandbox';
import type { HibernateMode, SandboxProvider, SandboxProviderFactory } from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';
import { createE2BClient } from './client';
import type { E2BClientFactory, E2BClientLike } from './client-like';
import {
  createOptsFor,
  e2bCapabilities,
  isGone,
  isGuestUnresponsive,
  networkUpdateFor,
  pauseModeFor,
  toProviderError,
} from './map';
import { narrow, SandboxInfoSchema, SnapshotInfoSchema } from './schemas';

export { createE2BClient } from './client';
export type { E2BClientFactory, E2BClientLike, E2BConnection } from './client-like';
export { e2bCapabilities } from './map';

/** The vault ref of the E2B API key (`execution/<provider>/<snake_field>`, plan 08 O5). */
export const E2B_API_KEY_REF = 'execution/e2b/api_key';
/** The SDK's default endpoint (`ConnectionOpts.domain`, d.ts:3984). */
export const E2B_DEFAULT_DOMAIN = 'e2b.app';
/** No `test:live` run against real E2B is recorded (plan 08 Task 1.1 acceptance is open): Settings shows a "not live-verified" badge until it is. */
export const E2B_LIVE_VERIFIED = false;

type FactoryCtx = Parameters<SandboxProviderFactory>[0];

/**
 * Build the provider from `execution.sandbox.providers.e2b.*` (minus the key) and the vault.
 * `deps.client` replaces the SDK facade; tests inject a mock so `pnpm test` stays offline.
 */
export function createE2BSandboxProvider(
  ctx: FactoryCtx,
  deps: { client?: E2BClientFactory } = {},
): SandboxProvider {
  const domain = ctx.config.domain || undefined;
  const template = ctx.config.template || undefined;
  const makeClient = deps.client ?? createE2BClient;
  const capabilities = e2bCapabilities({ domain: domain !== undefined });
  // The mode each box was paused with by THIS process; a restore of a box paused elsewhere
  // claims no processes (the manager's ledger keeps the authoritative mode).
  const pausedWith = new Map<string, HibernateMode>();

  const apiKey = async (): Promise<string | null> => {
    const key = await ctx.secrets.get(E2B_API_KEY_REF);
    return key ? key : null;
  };
  // Built on first use; a missing key is not kept, so a key set later is picked up.
  const clientNow = memoizeUntilReject(async (): Promise<E2BClientLike> => {
    const key = await apiKey();
    if (!key) {
      throw new SandboxProviderError(
        'auth',
        false,
        'no E2B API key: set execution.sandbox.providers.e2b.apiKey (stored at execution/e2b/api_key)',
      );
    }
    return makeClient({ apiKey: key, domain: domain ?? E2B_DEFAULT_DOMAIN });
  });
  /** One SDK call, its failure mapped to the port's typed error. */
  const call = async <T>(fn: (c: E2BClientLike) => Promise<T>): Promise<T> => {
    const c = await clientNow();
    try {
      return await fn(c);
    } catch (err) {
      throw toProviderError(err);
    }
  };

  return {
    capabilities,

    async isAvailable() {
      return (await apiKey()) !== null;
    },

    async create(spec) {
      const opts = createOptsFor(spec, {
        ...(template !== undefined ? { template } : {}),
        ...(domain !== undefined ? { domain } : {}),
      });
      const { sandboxId } = await call((c) => c.create(opts));
      // Every exec defaults its cwd to the workspace root (below), which a fresh box lacks: make
      // it once, before the seed or any exec. Both pause modes keep the filesystem (e2b d.ts
      // `SandboxPauseMode`: `full` and `filesystem` each save it), so a restore never needs this.
      // A box that cannot get one is killed: the manager never learns its id. Pinned by
      // `__tests__/provider-recorder.test.ts` ("creates the workspace root").
      try {
        await call(async (c) => {
          const r = await c.run(sandboxId, `mkdir -p ${SANDBOX_WORKSPACE_ROOT}`, {
            envs: {},
            onStdout: () => undefined,
            onStderr: () => undefined,
          });
          if (r.exitCode !== 0) {
            throw new Error(`mkdir -p ${SANDBOX_WORKSPACE_ROOT} exited ${r.exitCode}`);
          }
        });
      } catch (err) {
        await call((c) => c.kill(sandboxId)).catch((killErr: unknown) => {
          ctx.logger.warn('e2b: kill after a failed workspace mkdir failed', {
            sandboxId,
            error: String(killErr),
          });
        });
        throw err;
      }
      return {
        providerId: sandboxId,
        ...(spec.region !== undefined ? { region: spec.region } : {}),
      };
    },

    exec(h, cmd, o) {
      return callbackStreamToChunks(async (sink) => {
        const c = await clientNow();
        // No cwd given: the workspace root (`SANDBOX_WORKSPACE_ROOT`), so a goal's relative paths
        // land where the seed clones and `sandbox_inspect` reads, not in E2B's home directory.
        return c.run(h.providerId, cmd, {
          envs: { ...o.env },
          cwd: o.cwd ?? SANDBOX_WORKSPACE_ROOT,
          ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
          ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
          ...(o.signal ? { signal: o.signal } : {}),
          onStdout: (data) => sink.stdout(data),
          onStderr: (data) => sink.stderr(data),
        });
      }, toProviderError);
    },

    async hibernate(h, mode) {
      // `strict`: an unresponsive guest refuses the pause (503 -> busy) and keeps running.
      await call((c) => c.pause(h.providerId, { mode: pauseModeFor(mode), strict: true }));
      pausedWith.set(h.providerId, mode);
      return { handle: { ...h }, performed: mode };
    },

    async restore(h, spec) {
      let processesPreserved = pausedWith.get(h.providerId) === 'memory';
      // Built before any call, so a plan this adapter refuses never resumes a box.
      const network = networkUpdateFor(spec.egress, []);
      await call(async (c) => {
        try {
          await c.connect(h.providerId, { timeoutMs: spec.backstopIdleMs });
        } catch (err) {
          if (!isGuestUnresponsive(err)) throw err;
          // A snapshot taken while the guest agent hung resumes only from disk (d.ts:4358).
          await c.connect(h.providerId, { timeoutMs: spec.backstopIdleMs, onResume: 'reboot' });
          processesPreserved = false;
        }
        // `connect` resumes with the config the box was paused with (F2): send the restore
        // spec's egress now. A failure rejects, so the manager keeps the row hibernated and no
        // exec runs; the resumed box stays up at E2B until its own backstop. With the
        // credential proxy, its bind follows this call (it replaces the whole config).
        // Pinned by `__tests__/restore-egress.test.ts`.
        await c.updateNetwork(h.providerId, network);
      });
      pausedWith.delete(h.providerId);
      return { handle: { ...h }, processesPreserved };
    },

    async destroy(h) {
      try {
        await call((c) => c.kill(h.providerId));
      } catch (err) {
        if (!isGone(err)) throw err;
      }
      pausedWith.delete(h.providerId);
    },

    async status(h) {
      let info: unknown;
      try {
        info = await call((c) => c.getInfo(h.providerId));
      } catch (err) {
        if (isGone(err)) return 'gone';
        throw err;
      }
      return narrow(SandboxInfoSchema, info, 'sandbox info').state === 'paused'
        ? 'hibernated'
        : 'running';
    },

    async list(tags) {
      const raw = await call((c) =>
        c.list({ metadata: { ...tags }, state: ['running', 'paused'] }),
      );
      return (
        raw
          .map((r) => narrow(SandboxInfoSchema, r, 'sandbox list entry'))
          // Filtered again here: the orphan reaper destroys what this returns, so a server that
          // ignored the metadata query must never hand it another deployment's box.
          .filter((b) => Object.entries(tags).every(([k, v]) => b.metadata[k] === v))
          .map((b) => ({
            handle: { providerId: b.sandboxId },
            tags: { ...b.metadata },
            state: b.state === 'paused' ? ('hibernated' as const) : ('running' as const),
            createdAt: b.startedAt.getTime(),
          }))
      );
    },

    readFile: (h, path) => call((c) => c.readFile(h.providerId, path)),
    writeFile: (h, path, data) => call((c) => c.writeFile(h.providerId, path, data)),

    async touch(h, backstopIdleMs) {
      await call((c) => c.setTimeout(h.providerId, backstopIdleMs));
    },

    // Credential proxy (plan 08 Wave 4): E2B's egress proxy adds each rule's header outside the
    // box. A failure names the hosts and the SDK error's class only, never its message (which
    // could echo the payload), and nothing here logs or returns network info: `getInfo` readback
    // carries header values (`SandboxNetworkInfo.rules`, d.ts:10001) and `status` keeps only the
    // state (`SandboxInfoSchema`, ./schemas.ts). Pinned by `__tests__/credential-proxy.test.ts`.
    async bindCredentialProxy(h, egress, rules) {
      const network = networkUpdateFor(egress, rules);
      const c = await clientNow();
      try {
        await c.updateNetwork(h.providerId, network);
      } catch (err) {
        throw proxyBindError('E2B', toProviderError(err), rules);
      }
    },

    // Snapshots persist until deleted (d.ts:11895); `Sandbox.deleteSnapshot` answers `false` for an
    // unknown id (d.ts:10724), which is success here: the delete is idempotent.
    async deleteSnapshot(snapshotRef) {
      await call((c) => c.deleteSnapshot(snapshotRef));
    },

    async snapshot(h, _ttlMs) {
      // Filesystem only: a memory image of a box that just ran a token clone is never shared.
      // E2B snapshots persist until deleted (d.ts:11895), so `expiresAt` is null.
      const raw = await call((c) => c.createSnapshot(h.providerId, { mode: 'filesystem' }));
      return {
        snapshotRef: narrow(SnapshotInfoSchema, raw, 'snapshot').snapshotId,
        expiresAt: null,
      };
    },
  };
}
