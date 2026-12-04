// @ethosagent/execution-modal — the Modal sandbox provider (plan 08 Task 2.1).
//
// A thin `SandboxProvider` over the `modal` SDK. It only creates, runs in, snapshots,
// recreates and terminates boxes; lifecycle policy, the ledger, reapers, per-exec secrets and
// their scrub stay in `@ethosagent/execution-sandbox`, whose `SandboxLifecycleManager` is the
// only caller of these methods (extensions/execution-sandbox/src/__tests__/single-owner.test.ts).
//
// Hibernate is filesystem-only: `snapshotFilesystem({ ttlMs })`, then `terminate`; the image id
// rides in `SandboxHandle.snapshotRef` (the ledger stores it). A restore creates a new box from
// that image, so the id changes (`resumeIdentity: 'new'`).
//
// Credentials: the token pair is read from the vault at `execution/modal/token_id` and
// `execution/modal/token_secret` (where `config.update` vaults
// `execution.sandbox.providers.modal.tokenId|tokenSecret`, `secretRefForConfigKey` in
// packages/config/src/secrets.ts) and passed to the SDK explicitly. `isAvailable()` is that
// vault presence check and never dials Modal. This package reads no host env
// (`__tests__/no-process-env.test.ts`).

import { posix } from 'node:path';
import {
  callbackStreamToChunks,
  callWith,
  createdAtOrNow,
  ensureWorkspaceRoot,
  matchesTags,
  memoizeUntilReject,
  SANDBOX_WORKSPACE_ROOT,
} from '@ethosagent/execution-sandbox';
import type { SandboxProvider, SandboxProviderFactory } from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';
import { createModalClient } from './client';
import type { ModalClientFactory, ModalClientLike } from './client-like';
import {
  CREATED_TAG,
  createOptsFor,
  isGone,
  MODAL_DEFAULT_SNAPSHOT_TTL_MS,
  modalCapabilities,
  toProviderError,
} from './map';
import { ImageRefSchema, ListedSandboxSchema, narrow, PollSchema } from './schemas';

export { createModalClient } from './client';
export type {
  ModalClientFactory,
  ModalClientLike,
  ModalConnection,
  ModalCreateOpts,
} from './client-like';
export { MODAL_DEFAULT_SNAPSHOT_TTL_MS, modalCapabilities } from './map';

/** The vault ref of the Modal token id (`execution/<provider>/<snake_field>`, plan 08 O5). */
export const MODAL_TOKEN_ID_REF = 'execution/modal/token_id';
/** The vault ref of the Modal token secret. */
export const MODAL_TOKEN_SECRET_REF = 'execution/modal/token_secret';
/** The Modal App boxes live under when `providers.modal.app` is unset. */
export const MODAL_DEFAULT_APP = 'ethos-sandbox';

export const PROVIDER_NAME = 'modal';
/** Never run against a real Modal account (no `test:live` run recorded): Settings shows a "not live-verified" badge until it is. */
export const MODAL_LIVE_VERIFIED = false;

type FactoryCtx = Parameters<SandboxProviderFactory>[0];

const GPU_RE = /^[A-Za-z0-9-]+(:[1-9]\d*)?$/;

/**
 * Build the provider from `execution.sandbox.providers.modal.*` (minus the tokens) and the
 * vault. `deps.client` replaces the SDK facade; tests inject a mock so `pnpm test` stays offline.
 * `deps.now` is the clock for the created-at tag.
 */
export function createModalSandboxProvider(
  ctx: FactoryCtx,
  deps: { client?: ModalClientFactory; now?: () => number } = {},
): SandboxProvider {
  const now = deps.now ?? Date.now;
  const appName = ctx.config.app || MODAL_DEFAULT_APP;
  const environment = ctx.config.environment || undefined;
  const template = ctx.config.template || undefined;
  const gpu = ctx.config.gpu || undefined;
  const ttlHours = Number(ctx.config.snapshotTtlHours);
  const snapshotTtlMs =
    ctx.config.snapshotTtlHours !== undefined && Number.isFinite(ttlHours) && ttlHours > 0
      ? Math.round(ttlHours * 3_600_000)
      : MODAL_DEFAULT_SNAPSHOT_TTL_MS;
  const makeClient = deps.client ?? createModalClient;
  const capabilities = modalCapabilities({ snapshotTtlMs });

  const tokens = async (): Promise<{ id: string; secret: string } | null> => {
    const [id, secret] = await Promise.all([
      ctx.secrets.get(MODAL_TOKEN_ID_REF),
      ctx.secrets.get(MODAL_TOKEN_SECRET_REF),
    ]);
    return id && secret ? { id, secret } : null;
  };
  // Built on first use; missing tokens are not kept, so a pair set later is picked up.
  const clientNow = memoizeUntilReject(async (): Promise<ModalClientLike> => {
    const t = await tokens();
    if (!t) {
      throw new SandboxProviderError(
        'auth',
        false,
        'no Modal tokens: set execution.sandbox.providers.modal.tokenId and tokenSecret (stored at execution/modal/token_id and token_secret)',
      );
    }
    return makeClient({
      tokenId: t.id,
      tokenSecret: t.secret,
      appName,
      ...(environment !== undefined ? { environment } : {}),
    });
  });
  /** One SDK call, its failure mapped to the port's typed error. */
  const call = callWith(clientNow, toProviderError);
  /** Delete an image; already gone is success (the port requires idempotence), any other failure throws. */
  const deleteImage = async (imageId: string): Promise<void> => {
    try {
      await call((c) => c.deleteImage(imageId));
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  };
  /** Best-effort delete of an image nobody needs now; a failure is logged and the image expires with its ttl. */
  const dropImage = (imageId: string): Promise<void> =>
    deleteImage(imageId).catch((err: unknown) => {
      ctx.logger.warn('modal: image delete failed; it expires with its ttl', {
        imageId,
        error: String(err),
      });
    });
  /** Whether the box has ended (exited, terminated or never existed). */
  const ended = async (id: string): Promise<boolean> => {
    try {
      return narrow(PollSchema, await call((c) => c.poll(id)), 'poll result') !== null;
    } catch (err) {
      if (isGone(err)) return true;
      throw err;
    }
  };
  /** Terminate; a box that is already over (by any error shape) is a success. */
  const terminate = async (id: string): Promise<void> => {
    try {
      await call((c) => c.terminate(id));
    } catch (err) {
      if (!(await ended(id))) throw err;
    }
  };
  const gpuError = (): SandboxProviderError | undefined =>
    gpu !== undefined && !GPU_RE.test(gpu)
      ? new SandboxProviderError(
          'unsupported',
          false,
          `execution.sandbox.providers.modal.gpu '${gpu}' is not a GPU spec such as T4 or A100:2`,
        )
      : undefined;
  const absolute = (path: string): string => posix.resolve(SANDBOX_WORKSPACE_ROOT, path);

  /** Create a box from the spec; a missing/expired seed or restore image is `snapshot_expired`. */
  const createFrom = async (spec: Parameters<SandboxProvider['create']>[0]) => {
    const bad = gpuError();
    if (bad) throw bad;
    const opts = createOptsFor(spec, {
      ...(template !== undefined ? { template } : {}),
      ...(gpu !== undefined ? { gpu } : {}),
      now: now(),
    });
    // One image lookup, inside `create`: a gone seed or restore image comes back as `imageGone`.
    const made = await call((c) => c.create(opts));
    if ('imageGone' in made) {
      throw new SandboxProviderError(
        'snapshot_expired',
        false,
        `Modal image is gone: ${made.imageGone}`,
      );
    }
    return made;
  };

  return {
    capabilities,

    async isAvailable() {
      return (await tokens()) !== null;
    },

    async create(spec) {
      const { sandboxId } = await createFrom(spec);
      // A fresh image lacks the workspace root; a seed snapshot already has it. Pinned by
      // `__tests__/provider-recorder.test.ts`.
      if (spec.fromSnapshot === undefined) {
        await ensureWorkspaceRoot({
          run: (cmd) =>
            call((c) =>
              c.run(sandboxId, ['sh', '-c', cmd], {
                env: {},
                onStdout: () => undefined,
                onStderr: () => undefined,
              }),
            ),
          cleanup: () => terminate(sandboxId),
          logger: ctx.logger,
          cleanupLabel: 'modal: terminate',
          ids: { sandboxId },
          toError: toProviderError,
        });
      }
      return {
        providerId: sandboxId,
        ...(spec.region !== undefined ? { region: spec.region } : {}),
      };
    },

    exec(h, cmd, o) {
      return callbackStreamToChunks(async (sink) => {
        const c = await clientNow();
        // No cwd given: the workspace root, so a goal's relative paths land where the seed
        // clones and `sandbox_inspect` reads.
        return c.run(h.providerId, ['sh', '-c', cmd], {
          env: { ...o.env },
          workdir: o.cwd ?? SANDBOX_WORKSPACE_ROOT,
          ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
          ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
          ...(o.signal ? { signal: o.signal } : {}),
          onStdout: (data) => sink.stdout(data),
          onStderr: (data) => sink.stderr(data),
        });
      }, toProviderError);
    },

    async hibernate(h) {
      // Always filesystem: Modal memory snapshots are alpha and stay off (plan 08 D6), so a
      // memory request performs `filesystem` and the manager records the downgrade.
      const raw = await call((c) =>
        c.snapshotFilesystem(h.providerId, { ttlMs: capabilities.snapshotTtlMs }),
      );
      const { imageId } = narrow(ImageRefSchema, raw, 'snapshot image');
      try {
        await terminate(h.providerId);
      } catch (err) {
        // The box keeps running and the manager reverts the row: the new image is unneeded.
        await dropImage(imageId);
        throw err;
      }
      // The image this box was restored from is not dropped here: `restore` returned it as
      // `snapshotRef`, so the manager drops it once the ledger holds the new image.
      return {
        handle: { ...h, snapshotRef: imageId },
        performed: 'filesystem' as const,
      };
    },

    async restore(h, spec) {
      const imageId = h.snapshotRef;
      if (imageId === undefined) {
        throw new SandboxProviderError(
          'not_found',
          false,
          `Modal box ${h.providerId} has no snapshot image recorded to restore from`,
        );
      }
      const { sandboxId } = await createFrom({ ...spec, fromSnapshot: imageId });
      return {
        handle: {
          providerId: sandboxId,
          snapshotRef: imageId,
          ...(spec.region !== undefined ? { region: spec.region } : {}),
        },
        // The source image stays the row's ref until a checkpoint or hibernate replaces it, so a
        // restored box that idles out early can be restored again. The manager, not this adapter,
        // drops it once a new ref is in the ledger (checkpoint.ts `take`, `__tests__/checkpoint.test.ts`).
        processesPreserved: false,
      };
    },

    async destroy(h) {
      await terminate(h.providerId);
      // The row's latest image (a checkpoint, the hibernate image, or the restore source, carried
      // as `h.snapshotRef` by `handleOfRow`) dies with the row.
      if (h.snapshotRef !== undefined) await dropImage(h.snapshotRef);
    },

    // Unlike `dropImage` (best effort), a failure other than "already gone" propagates. Only a seed
    // row's ref is kept for a retry (`forgetSeedSnapshot`, `__tests__/orphan-reaper.test.ts`); for a
    // checkpoint or hibernate drop `manager.dropSnapshot` logs it and the image leaks until its ttl.
    deleteSnapshot: deleteImage,

    async status(h) {
      if (!(await ended(h.providerId))) return 'running';
      if (h.snapshotRef === undefined) return 'gone';
      const imageId = h.snapshotRef;
      try {
        await call((c) => c.imageExists(imageId));
        return 'hibernated';
      } catch (err) {
        if (isGone(err)) return 'gone';
        throw err;
      }
    },

    async list(tags) {
      const raw = await call((c) => c.list({ ...tags }));
      return (
        raw
          .map((r) => narrow(ListedSandboxSchema, r, 'sandbox list entry'))
          // Filtered again (`matchesTags`): the orphan reaper destroys what this returns.
          .filter((b) => matchesTags(b.tags, tags))
          .map((b) => {
            const { [CREATED_TAG]: created, ...own } = b.tags;
            return {
              handle: { providerId: b.sandboxId },
              tags: own,
              state: 'running' as const,
              // A box without the stamp (made by something else) counts as brand new: never reaped early.
              createdAt: createdAtOrNow(Number(created), now()),
            };
          })
      );
    },

    readFile: (h, path) => call((c) => c.readFile(h.providerId, absolute(path))),
    writeFile: (h, path, data) => call((c) => c.writeFile(h.providerId, absolute(path), data)),

    async snapshot(h, ttlMs) {
      // Filesystem only, never terminating: the box keeps running. A null ttl (indefinite) is
      // capped at the configured ttl so seed images do not accumulate forever.
      const ttl = ttlMs === null ? snapshotTtlMs : Math.min(ttlMs, snapshotTtlMs);
      const raw = await call((c) => c.snapshotFilesystem(h.providerId, { ttlMs: ttl }));
      return {
        snapshotRef: narrow(ImageRefSchema, raw, 'snapshot image').imageId,
        expiresAt: now() + ttl,
      };
    },
  };
}
