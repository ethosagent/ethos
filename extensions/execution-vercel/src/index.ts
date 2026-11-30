// @ethosagent/execution-vercel — the Vercel Sandbox provider (plan 08 Task 2.3).
//
// A thin `SandboxProvider` over `@vercel/sandbox@4.0.0`. It only creates, runs in, stops,
// resumes and deletes persistent sandboxes; lifecycle policy, the ledger, reapers, per-exec
// secrets and their scrub stay in `@ethosagent/execution-sandbox`, whose
// `SandboxLifecycleManager` is the only caller of these methods
// (extensions/execution-sandbox/src/__tests__/single-owner.test.ts).
//
// Credentials: the token is read from the vault at `execution/vercel/token` (where
// `config.update` vaults `execution.sandbox.providers.vercel.token`) and passed to the SDK
// explicitly with `teamId` and `projectId` (config). `isAvailable()` is that presence check and
// never dials Vercel; all three must be set, so the SDK's ambient OIDC fallback never applies.
// This package reads no host env (`__tests__/no-process-env.test.ts`).

import {
  callbackStreamToChunks,
  callWith,
  createdAtOrNow,
  ensureWorkspaceRoot,
  matchesTags,
  memoizeUntilReject,
  proxyBindError,
  SANDBOX_WORKSPACE_ROOT,
} from '@ethosagent/execution-sandbox';
import type { SandboxProvider, SandboxProviderFactory } from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';
import { createVercelClient, VERCEL_MAX_LISTED } from './client';
import type { VercelClientFactory, VercelClientLike } from './client-like';
import {
  createOptsFor,
  hibernationOf,
  isGone,
  isVercelPlan,
  networkPolicyFor,
  proxyNetworkPolicyFor,
  toProviderError,
  VERCEL_DEFAULT_PLAN,
  VERCEL_PLAN_MAX_MS,
  type VercelPlan,
  vercelCapabilities,
} from './map';
import { narrow, SandboxInfoSchema, SnapshotResultSchema, StopResultSchema } from './schemas';

export { createVercelClient, VERCEL_MAX_LISTED } from './client';
export type {
  VercelClientFactory,
  VercelClientLike,
  VercelConnection,
  VercelCreateOpts,
  VercelRunOpts,
} from './client-like';
export {
  VERCEL_DEFAULT_PLAN,
  VERCEL_PLAN_MAX_MS,
  VERCEL_REGIONS,
  vercelCapabilities,
} from './map';

export const PROVIDER_NAME = 'vercel';
/** Never run against a real Vercel account (no `test:live` run recorded): Settings shows a "not live-verified" badge until it is. */
export const VERCEL_LIVE_VERIFIED = false;
/** The vault ref of the Vercel access token (`execution/<provider>/<snake_field>`, plan 08 O5). */
export const VERCEL_TOKEN_REF = 'execution/vercel/token';

type FactoryCtx = Parameters<SandboxProviderFactory>[0];

/**
 * Build the provider from `execution.sandbox.providers.vercel.*` (minus the token) and the vault.
 * `deps.client` replaces the SDK facade and `deps.now` the clock; tests inject both so
 * `pnpm test` stays offline.
 */
export function createVercelSandboxProvider(
  ctx: FactoryCtx,
  deps: { client?: VercelClientFactory; now?: () => number } = {},
): SandboxProvider {
  const teamId = ctx.config.teamId || undefined;
  const projectId = ctx.config.projectId || undefined;
  const image = ctx.config.image || undefined;
  const now = deps.now ?? Date.now;
  const makeClient = deps.client ?? createVercelClient;
  const planCfg = ctx.config.plan || VERCEL_DEFAULT_PLAN;
  let plan: VercelPlan = VERCEL_DEFAULT_PLAN;
  if (isVercelPlan(planCfg)) plan = planCfg;
  else {
    // The safe default: the shorter session cap.
    ctx.logger.warn("vercel: unknown plan; using 'hobby' (45 min sessions)", { plan: planCfg });
  }
  const maxSessionMs = VERCEL_PLAN_MAX_MS[plan];
  const capabilities = vercelCapabilities({ plan });

  const token = async (): Promise<string | null> => {
    const t = await ctx.secrets.get(VERCEL_TOKEN_REF);
    return t ? t : null;
  };
  // Built on first use; a missing credential is not kept, so one set later is picked up.
  const clientNow = memoizeUntilReject(async (): Promise<VercelClientLike> => {
    const t = await token();
    if (!t || !teamId || !projectId) {
      throw new SandboxProviderError(
        'auth',
        false,
        'Vercel needs a token, teamId and projectId: set execution.sandbox.providers.vercel.token (stored at execution/vercel/token), .teamId and .projectId',
      );
    }
    return makeClient({ token: t, teamId, projectId });
  });
  /** One SDK call, its failure mapped to the port's typed error. */
  const call = callWith(clientNow, toProviderError);
  // Each running session's deadline (epoch ms) as THIS process last set or read it: `touch` runs
  // on every exec and skips the `getInfo` round trip while the deadline is far enough away.
  // Dropped on hibernate, restore and destroy (a new session has a new deadline).
  const deadlines = new Map<string, number>();
  const infoOf = async (name: string) =>
    narrow(SandboxInfoSchema, await call((c) => c.getInfo(name)), 'sandbox info');

  return {
    capabilities,

    async isAvailable() {
      return (await token()) !== null && teamId !== undefined && projectId !== undefined;
    },

    async create(spec) {
      const opts = createOptsFor(spec, { ...(image !== undefined ? { image } : {}), maxSessionMs });
      const started = now();
      const { name } = await call((c) => c.create(opts));
      // The default user cannot make the workspace root: root creates it, world-writable (one
      // tenant per microVM). A seed snapshot already has it; `-p` makes this a no-op there.
      // Pinned by `__tests__/provider-recorder.test.ts` ("creates the workspace root").
      await ensureWorkspaceRoot({
        command: `mkdir -p ${SANDBOX_WORKSPACE_ROOT} && chmod 0777 ${SANDBOX_WORKSPACE_ROOT}`,
        run: (cmd) =>
          call((c) =>
            c.run(name, cmd, {
              env: {},
              sudo: true,
              onStdout: () => undefined,
              onStderr: () => undefined,
            }),
          ),
        cleanup: async () => {
          await call((c) => c.delete(name));
        },
        logger: ctx.logger,
        cleanupLabel: 'vercel: delete',
        ids: { name },
        toError: toProviderError,
      });
      deadlines.set(name, started + opts.timeoutMs);
      return {
        providerId: name,
        ...(spec.region !== undefined ? { region: spec.region } : {}),
      };
    },

    exec(h, cmd, o) {
      return callbackStreamToChunks(async (sink) => {
        const c = await clientNow();
        // No cwd given: the workspace root (`SANDBOX_WORKSPACE_ROOT`), so a goal's relative paths
        // land where the seed clones and `sandbox_inspect` reads.
        return c.run(h.providerId, cmd, {
          env: { ...o.env },
          cwd: o.cwd ?? SANDBOX_WORKSPACE_ROOT,
          ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
          ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
          ...(o.signal ? { signal: o.signal } : {}),
          onStdout: (data) => sink.stdout(data),
          onStderr: (data) => sink.stderr(data),
        });
      }, toProviderError);
    },

    async hibernate(h, _mode) {
      deadlines.delete(h.providerId);
      // Only the filesystem survives (a `memory` ask is performed as `filesystem`: the manager
      // records `performed`). Persistent sandboxes snapshot on stop; a stop with no snapshot
      // behind it would lose the files silently, so it is refused as a failure.
      const stopped = narrow(
        StopResultSchema,
        await call((c) => c.stop(h.providerId)),
        'stop result',
      );
      if (stopped.snapshotId === undefined) {
        throw new SandboxProviderError(
          'unavailable',
          false,
          'Vercel stopped the sandbox but reported no snapshot, so its filesystem is not provably kept',
        );
      }
      return { handle: { ...h, snapshotRef: stopped.snapshotId }, performed: 'filesystem' };
    },

    async restore(h, spec) {
      // The egress may have changed since the box was made: the saved policy is replaced BEFORE
      // the new session starts (`Sandbox.update` on a stopped sandbox saves it for the next
      // session, dist/sandbox.d.ts:1113-1117), so a restored box never runs on a stale policy.
      const policy = networkPolicyFor(spec.egress);
      await call((c) => c.setNetworkPolicy(h.providerId, policy));
      deadlines.delete(h.providerId);
      await call((c) => c.resume(h.providerId));
      // A new session of the same sandbox: its processes are gone, its files are back.
      return { handle: { ...h }, processesPreserved: false };
    },

    async destroy(h) {
      deadlines.delete(h.providerId);
      try {
        await call((c) => c.delete(h.providerId));
      } catch (err) {
        if (!isGone(err)) throw err;
      }
    },

    async status(h) {
      try {
        return hibernationOf((await infoOf(h.providerId)).status);
      } catch (err) {
        if (isGone(err)) return 'gone';
        throw err;
      }
    },

    async list(tags) {
      // The SDK filters by ONE tag; every given tag is checked again here, because the orphan
      // reaper destroys what this returns and must never get another deployment's box.
      const first = Object.entries(tags)[0];
      const raw = await call((c) => c.list(first ? { key: first[0], value: first[1] } : undefined));
      if (raw.length >= VERCEL_MAX_LISTED) {
        ctx.logger.warn('vercel: list hit its cap; boxes past it are not seen this sweep', {
          cap: VERCEL_MAX_LISTED,
        });
      }
      const at = now();
      return raw
        .map((r) => narrow(SandboxInfoSchema, r, 'sandbox list entry'))
        .filter((b) => matchesTags(b.tags, tags))
        .map((b) => ({
          handle: { providerId: b.name },
          tags: { ...b.tags },
          state: hibernationOf(b.status),
          createdAt: createdAtOrNow(b.createdAt, at),
        }));
    },

    async readFile(h, path) {
      const data = await call((c) => c.readFile(h.providerId, path));
      if (data === null) throw new SandboxProviderError('not_found', false, `${path} not found`);
      return data;
    },
    writeFile: (h, path, data) => call((c) => c.writeFile(h.providerId, path, data)),

    async touch(h, backstopIdleMs) {
      // The deadline is wall-clock from session start, so "push out by backstopIdleMs" is a
      // top-up to that much remaining. A stopped sandbox is left alone: extending it would wake it.
      const known = deadlines.get(h.providerId);
      if (known !== undefined && known - now() >= backstopIdleMs) return;
      const info = await infoOf(h.providerId);
      if (hibernationOf(info.status) !== 'running') return;
      const at = now();
      const remaining = (info.expiresAt ?? at) - at;
      if (remaining >= backstopIdleMs) {
        if (info.expiresAt !== undefined) deadlines.set(h.providerId, info.expiresAt);
        return;
      }
      await call((c) => c.extendTimeout(h.providerId, backstopIdleMs - remaining));
      deadlines.set(h.providerId, at + backstopIdleMs);
    },

    // Credential proxy (plan 08 Wave 4): Vercel's network proxy adds each rule's header outside
    // the box. A failure names the hosts and the mapped code only, never the SDK message (which
    // could echo the policy), and nothing here logs or returns the policy: `getInfo` is narrowed
    // to `SandboxInfoSchema` (./schemas.ts). Pinned by `__tests__/credential-proxy.test.ts`.
    async bindCredentialProxy(h, egress, rules) {
      const policy = proxyNetworkPolicyFor(egress, rules);
      const c = await clientNow();
      try {
        await c.setNetworkPolicy(h.providerId, policy);
      } catch (err) {
        throw proxyBindError('Vercel', toProviderError(err), rules);
      }
    },

    async snapshot(h, ttlMs) {
      // The SDK stops the sandbox taking the snapshot; a persistent sandbox wakes on the next call.
      const snap = narrow(
        SnapshotResultSchema,
        await call((c) => c.snapshot(h.providerId, { expirationMs: ttlMs ?? 0 })),
        'snapshot',
      );
      return {
        snapshotRef: snap.snapshotId,
        expiresAt: snap.expiresAt ?? (ttlMs === null ? null : now() + ttlMs),
      };
    },
  };
}
