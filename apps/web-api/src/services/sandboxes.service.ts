import { join } from 'node:path';
import { resolveSandbox, type SandboxConfig } from '@ethosagent/config';
import { EthosError, type SecretsResolver, type Storage } from '@ethosagent/types';
import type { SandboxesOutputs } from '@ethosagent/web-contracts';
import {
  activityTail,
  destroyWorkspace,
  edgeActivity,
  hibernateWorkspace,
  inspectWorkspace,
  reapPlans,
  SANDBOX_WORKSPACE_ROOT,
  type SandboxActivityEvent,
  type SandboxCatalogItem,
  type SandboxRefused,
  type SandboxRuntime,
  sandboxHealth,
  sandboxListDoc,
  sandboxProviderNames,
  showWorkspace,
} from '@ethosagent/wiring';
import { sandboxCatalogOptions, toWire } from './sandbox-providers.service';
import type { SandboxRuntimeSource } from './sandbox-runtime';

// The web `sandboxes.*` RPC and `/sse/sandboxes/:key/activity` (plan 08 Task 1.5.4, S17).
//
//   - One source with the CLI: every method is one call into
//     packages/wiring/src/sandbox-admin.ts, the functions `ethos sandbox` and
//     `ethos doctor` call, so both show the same numbers and refuse the same
//     things (`confirm` is the CLI's `--yes`, `force` its `--force`). Pinned by
//     `__tests__/services/sandboxes.service.test.ts` ("same doc as the CLI").
//   - Borrowed runtime only: the runtime is the serving loop's
//     (`SandboxRuntimeSource`, sandbox-runtime.ts), resolved per call. This
//     service never composes a runtime, never opens `sandboxes.db`, never
//     disposes. With none borrowed, `list` and `health` answer `live: false`
//     and every other method is `NOT_CONFIGURED` (503).
//   - Visibility: the caller is the signed-in operator (the namespace is
//     cookie-only: absent from `SCOPE_MAP`, middleware/dual-auth.ts). The
//     operator sees every workspace key, `job:` and `eval:` included, because
//     `ethos sandbox ls` shows the operator every key. `inspect` keeps the
//     tool's rule and refuses `job:`/`eval:` (`inspectWorkspace`).
//   - Scrub: activity leaves through `edgeActivity` (`scrubbedActivity`,
//     extensions/execution-sandbox/src/activity-feed.ts) with the bound
//     secrets resolved once for that request or stream.
//   - `health` is reused for `SANDBOX_HEALTH_TTL_MS` (30 s): each answer runs a
//     dry-run orphan sweep (one provider `list`) per registered provider.

type Outputs = SandboxesOutputs;

export interface SandboxesServiceOptions {
  runtime: SandboxRuntimeSource;
  secrets: SecretsResolver;
  /** `execution.sandbox.*` as config.yaml holds it now. */
  readSandboxConfig(): Promise<SandboxConfig | undefined>;
  /** The Settings catalog (`sandboxCatalogOptions`): providers with a bounded `isAvailable()`. */
  catalog(): Promise<readonly SandboxCatalogItem[]>;
  devProviders: readonly string[];
  /** Whether `<dataDir>/sandboxes.db` exists; health never creates it (doctor's rule). */
  ledgerExists(): Promise<boolean>;
  clock?: () => number;
}

/** How long one `health` answer is reused (each costs a provider `list` per provider). */
export const SANDBOX_HEALTH_TTL_MS = 30_000;

/** The feed for one key, as the SSE route reads it: replay, then push, scrubbed. */
export interface SandboxActivityStream {
  since(seq: number): SandboxActivityEvent[];
  tail(n: number): SandboxActivityEvent[];
  subscribe(fn: (e: SandboxActivityEvent) => void): () => void;
}

/** The borrowed runtime's type, re-exported for `CreateWebApiOptions.sandbox` (index.ts). */
export type { SandboxRuntime };

const refusal = (r: SandboxRefused) => ({ ok: false as const, reason: r.reason, message: r.cause });

export class SandboxesService {
  private readonly clock: () => number;
  private healthCache: { at: number; report: Promise<Outputs['health']> } | undefined;

  constructor(private readonly opts: SandboxesServiceOptions) {
    this.clock = opts.clock ?? Date.now;
  }

  private rt(): SandboxRuntime {
    const rt = this.opts.runtime();
    if (!rt) {
      throw new EthosError({
        code: 'NOT_CONFIGURED',
        cause: 'No sandbox runtime in this process: the agent loop has not started.',
        action: 'Finish onboarding or restart `ethos serve`, then reload.',
      });
    }
    return rt;
  }

  async list(): Promise<Outputs['list']> {
    const rt = this.opts.runtime();
    if (!rt) return { live: false, workspaces: [], providers: [] };
    return { live: true, ...(await sandboxListDoc(rt, this.clock())) };
  }

  async get(key: string): Promise<Outputs['get']> {
    const r = await showWorkspace(this.rt(), key, this.clock());
    return r.ok ? { ...r, root: SANDBOX_WORKSPACE_ROOT } : refusal(r);
  }

  async hibernate(key: string): Promise<Outputs['hibernate']> {
    const r = await hibernateWorkspace(this.rt(), key, 'web');
    return r.ok ? r : refusal(r);
  }

  async destroy(key: string, force: boolean): Promise<Outputs['destroy']> {
    // `confirm` is a literal `true` in the schema: an unconfirmed call never reaches here.
    const r = await destroyWorkspace(this.rt(), key, { confirm: true, force, by: 'web' });
    return r.ok ? r : refusal(r);
  }

  async activityTail(key: string, n = 200): Promise<Outputs['activityTail']> {
    return { events: await activityTail(this.rt(), key, n, this.opts.secrets) };
  }

  async inspect(
    input: Parameters<typeof inspectWorkspace>[2] & { key: string },
  ): Promise<Outputs['inspect']> {
    const { key, ...args } = input;
    return inspectWorkspace(this.rt(), key, args, this.opts.secrets);
  }

  async reapDryRun(): Promise<Outputs['reapDryRun']> {
    const rt = this.rt();
    const cfg = resolveSandbox(await this.opts.readSandboxConfig());
    const providers = sandboxProviderNames(cfg, await rt.rows());
    return { dryRun: true, providers: await reapPlans(rt, providers, { dryRun: true }) };
  }

  /** The doctor section; one answer is shared for `SANDBOX_HEALTH_TTL_MS`, in flight included. */
  health(): Promise<Outputs['health']> {
    const now = this.clock();
    const have = this.healthCache;
    if (have && now - have.at < SANDBOX_HEALTH_TTL_MS) return have.report;
    const report = this.readHealth();
    this.healthCache = { at: now, report };
    report.catch(() => {
      if (this.healthCache?.report === report) this.healthCache = undefined;
    });
    return report;
  }

  private async readHealth(): Promise<Outputs['health']> {
    const borrowed = this.opts.runtime();
    const [saved, exists, catalog] = await Promise.all([
      this.opts.readSandboxConfig(),
      borrowed ? this.opts.ledgerExists() : false,
      this.opts.catalog(),
    ]);
    const rt = borrowed && exists ? borrowed : undefined;
    const report = await sandboxHealth({
      cfg: resolveSandbox(saved),
      devProviders: this.opts.devProviders,
      catalog,
      rt,
    });
    // Readonly region lists onto the wire shape (`toWire`), the same as `execution.sandboxProviders`.
    const providers = report.providers.map(({ declared, effective, ...p }) => ({
      ...p,
      ...(declared ? { declared: toWire(declared) } : {}),
      ...(effective ? { effective: toWire(effective) } : {}),
    }));
    return { live: borrowed !== undefined, ...report, providers };
  }

  /** The activity stream for one key (the SSE route), with the bound values resolved once. */
  async activityStream(key: string): Promise<SandboxActivityStream> {
    const feed = await edgeActivity(this.rt(), this.opts.secrets);
    return {
      since: (seq) => feed.since(key, seq),
      tail: (n) => feed.tail(key, n),
      subscribe: (fn) => feed.subscribe(key, fn),
    };
  }
}

/**
 * Both sandbox surfaces of `assembleWebApi` over ONE borrowed runtime getter (the serving
 * process's live `SandboxRuntime`, services/sandbox-runtime.ts): the Settings catalog options
 * (`ExecutionService`) and this service, sharing one catalog source.
 */
export function sandboxSurfaces(opts: {
  runtime: SandboxRuntimeSource;
  env: Record<string, string | undefined>;
  storage: Storage;
  secrets: SecretsResolver;
  dataDir: string;
  readConfig(): Promise<{ executionSandbox?: SandboxConfig } | null>;
}) {
  const catalogOptions = sandboxCatalogOptions(
    { env: opts.env, storage: opts.storage, dataDir: opts.dataDir, secrets: opts.secrets },
    opts.runtime,
  );
  const service = new SandboxesService({
    runtime: opts.runtime,
    secrets: opts.secrets,
    readSandboxConfig: async () => (await opts.readConfig())?.executionSandbox,
    catalog: catalogOptions.sandboxCatalog,
    devProviders: catalogOptions.devSandboxProviders,
    ledgerExists: async () =>
      (await opts.storage.exists(join(opts.dataDir, 'sandboxes.db'))) === true,
  });
  return { catalogOptions, service };
}
