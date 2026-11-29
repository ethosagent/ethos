// Cloud sandbox composition (plan 08 Task 0.11): the provider registry's
// built-ins, the `sandboxes.db` ledger, one `SandboxLifecycleManager` and one
// `SandboxExecutionBackend` per provider (cached, like ssh), the reapers, and
// the provider catalog Settings lists.
//
//   - The `fake` provider is registered only when the process was booted
//     with `ETHOS_SANDBOX_FAKE=1` (`devSandboxProvidersFromEnv`, read by the
//     app-entry hosts apps/ethos/src/wiring.ts and apps/web-api/src/index.ts).
//     Otherwise `execution.sandbox.provider: fake` is `provider-unknown`.
//     Pinned by `__tests__/sandbox-fake-gate.test.ts`.
//   - `execution.sandbox.env.<NAME>` stays a `${secrets:…}` reference on the
//     loaded config (`resolveConfigSecrets` skips it); the backend resolves it
//     per exec (`SandboxExecutionBackend.resolveBindings`). A value that is
//     not a reference refuses the backend build, naming the key.
//   - The ledger's parent directory is created through `Storage.mkdir`;
//     `SQLiteSandboxLedger` itself never touches the filesystem.
//   - Each manager's 30 s heartbeat, the idle reaper (60 s, after a policy
//     refresh: `sandbox-policy.ts`) and the orphan reaper (first sweep 30 s
//     in, then 15 min) start together and stop once each in `dispose()`. Pinned by
//     `__tests__/compose-sandbox.test.ts`.
//   - Git seeding (plan 08 S7, Task 1.3): `execution.sandbox.seed.*` becomes one
//     `createSeedEngine` shared by every manager. The token stays a
//     `${secrets:…}` reference and is resolved per create; the ref resolves on
//     the host (`hostRefResolver`, sandbox-seed-resolver.ts). Seed snapshot rows
//     expire at the live `snapshotTtlHours` (seed.ts).
//   - `session:`, `job:` and `eval:` keys get S10 retention after every exec
//     (`retainAfterExec`), so a workspace nothing releases still ends at the
//     orphan reaper; `goal:` retention is the goal port's. An `eval:` key may
//     also be destroyed eagerly at case end (`evalCaseEndRelease`).
// Only the manager calls provider lifecycle methods (plan 08 S4,
// extensions/execution-sandbox/src/__tests__/single-owner.test.ts).

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  parseConfigYaml,
  type ResolvedSandboxConfig,
  resolveSandbox,
  type SandboxConfig,
  sandboxProviderFactoryConfig,
  secretRefFromValue,
} from '@ethosagent/config';
import {
  ActivityFeed,
  type ActivityReader,
  ALL_SANDBOX_STATES,
  createSeedEngine,
  DEPLOYMENT_DEFAULT_TEMPLATE,
  DefaultSandboxProviderRegistry,
  egressPlan,
  type NetworkPolicy,
  providerMetrics,
  retentionFor,
  type SandboxActivityEntry,
  SandboxExecutionBackend,
  SandboxIdleReaper,
  type SandboxLedgerPort,
  SandboxLifecycleManager,
  SandboxOrphanReaper,
  type SandboxProviderMetrics,
  type SandboxRow,
  type SeedEngine,
} from '@ethosagent/execution-sandbox';
import { createFakeSandboxProvider } from '@ethosagent/execution-sandbox/testing';
import { SQLiteSandboxLedger } from '@ethosagent/sandbox-ledger';
import type {
  EgressPlan,
  Logger,
  SandboxCapabilities,
  SandboxProvider,
  SandboxProviderFactory,
  SandboxProviderRegistry,
  SandboxWorkloadKind,
  SecretsResolver,
  Storage,
} from '@ethosagent/types';
import { workloadKindOf } from '@ethosagent/types';
import type { SandboxPostureInput } from './resolve-execution-posture';
import { BUILTIN_SANDBOX_PROVIDERS, builtinFacts, isOffered } from './sandbox-builtins';
import {
  createSandboxPolicySource,
  SANDBOX_POLICY_TICK_MS,
  type SandboxPolicySource,
} from './sandbox-policy';
import { hostRefResolver } from './sandbox-seed-resolver';

export type { SandboxProviderMetrics };

/** Providers registered only under a dev flag (plan 08 S5). */
export const DEV_SANDBOX_PROVIDERS = ['fake'] as const;

/** `['fake']` when `ETHOS_SANDBOX_FAKE=1`, else `[]`. Hosts pass their env; wiring reads none. */
export function devSandboxProvidersFromEnv(env: Record<string, string | undefined>): string[] {
  return env.ETHOS_SANDBOX_FAKE === '1' ? ['fake'] : [];
}

/** The dev fake's demo seed remote (no network: the fake's simulated git serves it). */
export const DEV_FAKE_SEED_URL = 'https://fake-git.invalid/ethos/demo.git';
/** Its one commit. A 40-hex ref resolves to itself, so the drill needs no ref lookup. */
export const DEV_FAKE_SEED_COMMIT = 'e7405000000000000000000000000000000000de';

interface BuiltinRegistration {
  devProviders: readonly string[];
  storage: Storage;
  dataDir: string;
}

/**
 * Register the built-in providers (`BUILTIN_SANDBOX_PROVIDERS`, sandbox-builtins.ts; each usable
 * only once its credential is in the vault: its `isAvailable()` is that presence check), and the
 * dev `fake` only when flagged. A built-in that is not `offered` (Fly Machines until its live
 * spike) is never registered here: a runtime never builds it. Only the Settings catalog lists it,
 * into its own private registry (`sandboxCatalog`). A name already registered is left alone.
 * Pinned by `__tests__/sandbox-builtins.test.ts` ("the offered gate").
 */
export function registerBuiltinSandboxProviders(
  registry: SandboxProviderRegistry,
  opts: BuiltinRegistration,
): void {
  registerBuiltins(registry, opts, false);
}

function registerBuiltins(
  registry: SandboxProviderRegistry,
  opts: BuiltinRegistration,
  includeUnoffered: boolean,
): void {
  for (const [name, b] of Object.entries(BUILTIN_SANDBOX_PROVIDERS)) {
    if (!isOffered(b) && !includeUnoffered) continue;
    if (!registry.get(name)) registry.register(name, b.factory);
  }
  if (opts.devProviders.includes('fake') && !registry.get('fake')) {
    registry.register('fake', () =>
      createFakeSandboxProvider({
        mode: 'filesystem',
        egress: 'domain',
        snapshot: true,
        persist: { storage: opts.storage, dataDir: opts.dataDir },
        gitRemotes: {
          [DEV_FAKE_SEED_URL]: {
            branches: { main: DEV_FAKE_SEED_COMMIT },
            files: { 'README.md': '# ethos seed demo\n' },
          },
        },
      }),
    );
  }
}

/** One provider as the Settings catalog reports it (`SandboxCatalogEntry`, apps/web-api). */
export interface SandboxCatalogItem {
  name: string;
  available: boolean;
  capabilities: SandboxCapabilities;
  source: 'builtin' | 'dev' | 'plugin';
  /** May be the active provider (`BuiltinSandboxProvider.offered`); false = listed, refused as active. */
  offered: boolean;
  /** Has run against the real vendor (`BuiltinSandboxProvider.liveVerified`); the dev fake needs no vendor. */
  liveVerified: boolean;
  /** Restore percentiles, refusals, downgrades and seed snapshots (Task 1.6, `providerMetrics`). */
  metrics: SandboxProviderMetrics;
  /**
   * Why the factory refused the saved `execution.sandbox.providers.<name>.*` (a bad hand-edited
   * value). The entry is then `available: false` with the capabilities of the provider's defaults,
   * so Settings still lists it and the operator can fix the key.
   */
  configError?: string;
}

/**
 * Per-provider metrics from `<dataDir>/sandboxes.db`, opened read-only in effect: a missing
 * file reports zeros and is never created. The one reader behind `ethos sandbox ls --json`,
 * `ethos doctor` and the `execution.sandboxProviders` RPC. Each provider costs a fixed number of
 * aggregate reads (`SandboxLedgerPort.providerStats`), never one per row. With `runtime`, its live
 * ledger answers and no second handle is opened.
 */
export async function readSandboxMetrics(opts: {
  storage: Storage;
  dataDir: string;
  providers: readonly string[];
  runtime?: Pick<SandboxRuntime, 'metrics'>;
}): Promise<SandboxProviderMetrics[]> {
  if (opts.runtime) return opts.runtime.metrics(opts.providers);
  const path = join(opts.dataDir, 'sandboxes.db');
  if (!(await opts.storage.exists(path))) {
    return opts.providers.map((p) => providerMetrics(EMPTY_LEDGER, p));
  }
  const ledger = new SQLiteSandboxLedger(path);
  try {
    return opts.providers.map((p) => providerMetrics(ledger, p));
  } finally {
    ledger.close();
  }
}

const EMPTY_LEDGER: Pick<SandboxLedgerPort, 'providerStats'> = {
  providerStats: () => ({
    workspaces: 0,
    restoreDurationsMs: [],
    pauseRefusals: 0,
    downgrades: 0,
    seedSnapshots: 0,
  }),
};

/** `isAvailable()` bounded so a hung provider reads as unavailable, never as a hung page. */
export async function availableWithin(probe: () => Promise<boolean>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((r) => {
    timer = setTimeout(() => r(false), ms);
  });
  try {
    return await Promise.race([probe().catch(() => false), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** How long one catalog answer is reused: a Settings page load probes once, not per request. */
export const SANDBOX_CATALOG_TTL_MS = 5_000;

/**
 * The catalog behind `execution.sandboxProviders` (Settings). Each provider is
 * built from its factory and asked `isAvailable()` within `timeoutMs` (2 s),
 * all in parallel; the answer is reused for `SANDBOX_CATALOG_TTL_MS` and a call
 * made while one is in flight shares it. Pinned by
 * `__tests__/compose-sandbox.test.ts` ("catalog").
 */
export function sandboxCatalog(opts: {
  devProviders: readonly string[];
  storage: Storage;
  dataDir: string;
  secrets: SecretsResolver;
  logger: Logger;
  /**
   * Extra factories (a plugin's, a test's) listed beside the built-ins. They are copied into the
   * catalog's own registry: the catalog never takes, or writes to, a runtime registry, so a
   * provider it lists but does not offer (Fly Machines) can never reach a runtime through it.
   */
  providers?: Readonly<Record<string, SandboxProviderFactory>>;
  timeoutMs?: number;
  clock?: () => number;
  /** The process's live runtime, when it has one: its ledger answers the metrics. */
  runtime?: () => Pick<SandboxRuntime, 'metrics'> | undefined;
}): () => Promise<SandboxCatalogItem[]> {
  const clock = opts.clock ?? Date.now;
  let cached: { at: number; list: Promise<SandboxCatalogItem[]> } | undefined;
  // The saved `execution.sandbox.*` block, so declared capabilities follow config.yaml
  // (an E2B `domain` makes the region the operator's). Unreadable -> defaults.
  const savedSandbox = async (): Promise<ResolvedSandboxConfig> => {
    try {
      const src = await opts.storage.read(join(opts.dataDir, 'config.yaml'));
      return resolveSandbox(src === null ? undefined : parseConfigYaml(src).executionSandbox);
    } catch (err) {
      opts.logger.warn('sandbox catalog: config.yaml did not parse', { error: String(err) });
      return resolveSandbox(undefined);
    }
  };
  const probe = async (
    name: string,
    registry: SandboxProviderRegistry,
    saved: ResolvedSandboxConfig,
  ) => {
    const factory = registry.get(name);
    if (!factory) return undefined;
    const build = (config: Readonly<Record<string, string>>) =>
      factory({ config, secrets: opts.secrets, logger: opts.logger });
    let provider: SandboxProvider;
    let configError: string | undefined;
    try {
      provider = await build(sandboxProviderFactoryConfig(saved, name));
    } catch (err) {
      // A bad saved value: list the provider with its defaults' capabilities, unavailable, and
      // say why, so Settings can show and fix the key. A factory that refuses even its defaults
      // is not listed.
      configError = err instanceof Error ? err.message : String(err);
      opts.logger.warn('sandbox catalog: provider factory failed', { name, error: configError });
      try {
        provider = await build({});
      } catch {
        return undefined;
      }
    }
    const source = (DEV_SANDBOX_PROVIDERS as readonly string[]).includes(name)
      ? 'dev'
      : name.includes('/')
        ? 'plugin'
        : 'builtin';
    const facts = builtinFacts(name);
    const item: Omit<SandboxCatalogItem, 'metrics'> = {
      name,
      available:
        configError === undefined &&
        (await availableWithin(() => provider.isAvailable(), opts.timeoutMs ?? 2000)),
      capabilities: provider.capabilities,
      source,
      offered: facts.offered,
      liveVerified: source === 'dev' ? true : facts.liveVerified,
      ...(configError !== undefined ? { configError } : {}),
    };
    return item;
  };
  return () => {
    const now = clock();
    if (cached && now - cached.at < SANDBOX_CATALOG_TTL_MS) return cached.list;
    // A private registry per refresh: Settings lists every built-in, offered or not, so a
    // not-yet-offered provider's keys stay visible, without it ever entering a runtime registry.
    const registry = new DefaultSandboxProviderRegistry();
    for (const [name, factory] of Object.entries(opts.providers ?? {})) {
      registry.register(name, factory);
    }
    registerBuiltins(registry, opts, true);
    // The saved config and the ledger metrics are independent reads: run them together. Metrics
    // are read for every registered name; the probes then drop the ones that did not build.
    const names = registry.list();
    const live = opts.runtime?.();
    const metricsRead = readSandboxMetrics({
      storage: opts.storage,
      dataDir: opts.dataDir,
      providers: names,
      ...(live ? { runtime: live } : {}),
    }).catch((err: unknown) => {
      opts.logger.warn('sandbox catalog: sandboxes.db did not read', { error: String(err) });
      return [] as SandboxProviderMetrics[];
    });
    const list = Promise.all([
      savedSandbox().then((saved) =>
        Promise.all(names.map((name) => probe(name, registry, saved))),
      ),
      metricsRead,
    ]).then(([all, metrics]) =>
      all
        .filter((i): i is Omit<SandboxCatalogItem, 'metrics'> => i !== undefined)
        .map((i) => ({
          ...i,
          metrics:
            metrics.find((m) => m.provider === i.name) ?? providerMetrics(EMPTY_LEDGER, i.name),
        })),
    );
    cached = { at: now, list };
    list.catch(() => {
      if (cached?.list === list) cached = undefined;
    });
    return list;
  };
}

/**
 * `EvalRunOptions.onCaseEnd` bound to a runtime (plan 08 Task 1.5): the eager fast path that
 * destroys the case's `eval:` workspace through the manager that owns it
 * (`SandboxRuntime.release`). A key with no ledger row (the case never touched a sandbox) is
 * skipped. A refused or failed release is logged, never thrown: the workspace already carries
 * `retain_until` from its last exec (`retainAfterExec`), so the orphan reaper ends it. Pinned by
 * `__tests__/sandbox-seed-wiring.test.ts` ("evalCaseEndRelease").
 */
export function evalCaseEndRelease(
  runtime: Pick<SandboxRuntime, 'release' | 'row'>,
  logger: Logger,
): (sessionKey: string) => Promise<void> {
  return async (key) => {
    try {
      const row = await runtime.row(key);
      if (!row || row.state === 'destroyed') return;
      if (!(await runtime.release(key))) {
        logger.warn('eval case end: sandbox release refused; retention will destroy it', { key });
      }
    } catch (err) {
      logger.warn('eval case end: sandbox release failed; retention will destroy it', {
        key,
        error: String(err),
      });
    }
  };
}

export interface ComposeSandboxInput {
  /** `execution.sandbox.*` as loaded (`EthosConfig.executionSandbox`), env still references. */
  sandbox: SandboxConfig | undefined;
  registry: SandboxProviderRegistry;
  dataDir: string;
  storage: Storage;
  secrets: SecretsResolver;
  logger: Logger;
  /** Ledger override (tests); default `<dataDir>/sandboxes.db`. */
  ledger?: SandboxLedgerPort & { close?: () => void };
  /** Live policy override; default re-reads `<dataDir>/config.yaml`. */
  policy?: SandboxPolicySource;
  /** Start heartbeats and reapers as managers are built. False for one-shot CLI commands. */
  startReapers: boolean;
  clock?: () => number;
  /** Fired once per workspace that becomes `lost`. */
  onLost?: (key: string, reason: string) => void;
  /** Fired once per lifecycle event the runtime's activity feed records (plan 08 Task 1.5.1). */
  onEvent?: (key: string, entry: SandboxActivityEntry) => void;
}

export interface SandboxRuntime {
  readonly policy: SandboxPolicySource;
  /** `execution.sandbox.workloads`: the kinds the router sends to the sandbox (Task 1.4). */
  readonly workloads: readonly SandboxWorkloadKind[];
  /**
   * Metrics for `providers`, or else every provider that is configured or has ledger rows
   * (Task 1.6), from the live ledger: a fixed number of aggregate reads per provider.
   */
  metrics(providers?: readonly string[]): Promise<SandboxProviderMetrics[]>;
  /** Where the git seed checks the repo out, when `execution.sandbox.seed.git.url` is set. */
  readonly seedDir: string | undefined;
  /** Destroy a key's box through the manager that owns its row (eval case end); true when gone. */
  release(key: string): Promise<boolean>;
  /** What `resolveExecutionPosture`'s sandbox arm reads. Prime first so capabilities answer. */
  postureInput(): SandboxPostureInput;
  /** Build every provider config.yaml names (`provider` and each `for.<id>`). */
  primeConfigured(): Promise<void>;
  /** At boot: build the configured providers' managers, which starts their reapers (first orphan sweep 30 s later). */
  startConfigured(): Promise<void>;
  /** Whether the registry has a provider by this name. */
  known(name: string): boolean;
  /** Build the named providers now, so `capabilitiesOf` can answer synchronously. */
  prime(names: readonly string[]): Promise<void>;
  /** The provider's declared capabilities, once primed; undefined when unknown or unbuilt. */
  capabilitiesOf(name: string): SandboxCapabilities | undefined;
  managerFor(name: string): Promise<SandboxLifecycleManager>;
  backendFor(name: string): Promise<SandboxExecutionBackend>;
  /** The managers built so far. */
  managers(): SandboxLifecycleManager[];
  /** The manager already built for a provider, if any (synchronous). */
  builtManager(name: string): SandboxLifecycleManager | undefined;
  /** Every ledger row, all providers (read only). */
  rows(): Promise<SandboxRow[]>;
  /** The key's ledger row, any provider (a primary-key read). */
  row(key: string): Promise<SandboxRow | null>;
  /** The goal run lease that holds a key, when a goal holds it. */
  setHolder(key: string, lease: string | undefined): void;
  /** True while any manager has a lifecycle step in flight (the busy source). */
  transitioning(): boolean;
  orphanReaperFor(name: string): Promise<SandboxOrphanReaper>;
  /**
   * The runtime's one activity feed (plan 08 Task 1.5.1), shared by every manager; a key's row
   * belongs to one provider, so its events come from that provider's manager only. A subscription
   * made before any manager exists covers them all. Pinned by `__tests__/sandbox-admin.test.ts`
   * ("a subscription made before any manager").
   */
  readonly activity: ActivityReader;
  /** `execution.sandbox.env` as `NAME → SecretRef`: what an exec binds, so a reader can scrub it. */
  readonly boundEnv: Readonly<Record<string, string>>;
  /** Stop every heartbeat and reaper, then close the ledger. Backends are the routing's to dispose. */
  dispose(): Promise<void>;
}

export function composeSandbox(input: ComposeSandboxInput): SandboxRuntime {
  const cfg = resolveSandbox(input.sandbox);
  const policy =
    input.policy ??
    createSandboxPolicySource({
      storage: input.storage,
      configPath: join(input.dataDir, 'config.yaml'),
      initial: input.sandbox,
      logger: input.logger,
    });
  const processHolder = `process:${process.pid}:${randomUUID()}`;
  const holders = new Map<string, string>();
  const providers = new Map<string, SandboxProvider>();
  // `isAvailable()` per built provider (a vault presence check for e2b), read by the posture.
  const available = new Map<string, boolean>();
  const managers = new Map<string, SandboxLifecycleManager>();
  const managerBuilds = new Map<string, Promise<SandboxLifecycleManager>>();
  const backends = new Map<string, Promise<SandboxExecutionBackend>>();
  const idle: SandboxIdleReaper[] = [];
  const orphans = new Map<string, SandboxOrphanReaper>();
  let ledger: Promise<SandboxLedgerPort & { close?: () => void }> | undefined;
  let tick: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  // The runtime's one activity feed, handed to every manager: one seq for all providers, and a
  // subscription made before any manager exists still receives the first manager's events.
  const activity = new ActivityFeed({
    bufferLines: () => policy.get().activityBufferLines,
    ...(input.clock ? { clock: input.clock } : {}),
    ...(input.onEvent ? { onLifecycle: input.onEvent } : {}),
  });

  // Refused up front: a literal value would otherwise be looked up as a ref name.
  const envRefs: Record<string, string> = {};
  const envErrors: string[] = [];
  for (const [name, value] of Object.entries(cfg.env)) {
    const ref = secretRefFromValue(value);
    if (ref === null)
      envErrors.push(`execution.sandbox.env.${name} must be a \${secrets:…} reference`);
    else envRefs[name] = ref;
  }

  // The seed engine, shared by every manager. A token that is not a reference refuses the backend.
  let seed: SeedEngine | undefined;
  const seedCfg = cfg.seed;
  if (seedCfg) {
    const tokenRef =
      seedCfg.tokenSecret === undefined ? undefined : secretRefFromValue(seedCfg.tokenSecret);
    if (tokenRef === null) {
      envErrors.push(`execution.sandbox.seed.git.tokenSecret must be a \${secrets:…} reference`);
    } else {
      seed = createSeedEngine({
        url: seedCfg.url,
        ref: seedCfg.ref,
        depth: seedCfg.depth,
        reuseSnapshot: seedCfg.reuseSnapshot,
        ...(tokenRef !== undefined ? { token: () => seedToken(tokenRef) } : {}),
        resolveRemoteRef: hostRefResolver({ logger: input.logger }),
        snapshotTtlMs: () => policy.get().snapshotTtlHours * 3_600_000,
      });
    }
  }
  async function seedToken(ref: string): Promise<string> {
    const value = await input.secrets.get(ref);
    if (value === null) {
      throw new Error(`execution.sandbox.seed.git.tokenSecret: vault entry ${ref} is empty`);
    }
    return value;
  }
  // S10: a chat, job or eval workspace is destroyed `retainHours` after its last exec.
  const retainAfterExec = (key: string, at: number): number | null => {
    const kind = workloadKindOf(key);
    if (kind === null || kind === 'goals') return null;
    const retainHours = policy.get().retainHours;
    return retentionFor({ kind, status: 'last-exec', retainHours, at }).destroyAt;
  };

  const openLedger = () => {
    ledger ??= (async () => {
      if (input.ledger) return input.ledger;
      await input.storage.mkdir(input.dataDir);
      return new SQLiteSandboxLedger(join(input.dataDir, 'sandboxes.db'));
    })();
    return ledger;
  };

  async function providerFor(name: string): Promise<SandboxProvider> {
    const have = providers.get(name);
    if (have) return have;
    const factory = input.registry.get(name);
    if (!factory) throw new Error(`sandbox provider '${name}' is not registered`);
    const built = await factory({
      config: sandboxProviderFactoryConfig(cfg, name),
      secrets: input.secrets,
      logger: input.logger,
    });
    providers.set(name, built);
    return built;
  }

  function startTick(): void {
    if (tick || !input.startReapers) return;
    tick = setInterval(() => {
      void (async () => {
        await policy.refresh();
        for (const reaper of idle) await reaper.sample();
      })().catch((err: unknown) =>
        input.logger.warn('sandbox idle tick failed', { error: String(err) }),
      );
    }, SANDBOX_POLICY_TICK_MS);
    tick.unref?.();
  }

  function managerFor(name: string): Promise<SandboxLifecycleManager> {
    const pending = managerBuilds.get(name);
    if (pending) return pending;
    const build = (async () => {
      if (disposed) throw new Error('sandbox runtime is disposed');
      const provider = await providerFor(name);
      const caps = provider.capabilities;
      const manager = new SandboxLifecycleManager({
        provider,
        ledger: await openLedger(),
        spec: {
          template: cfg.template ?? DEPLOYMENT_DEFAULT_TEMPLATE,
          cpu: cfg.cpu,
          memoryMb: cfg.memoryMb,
          ...(cfg.region !== undefined ? { region: cfg.region } : {}),
          egress: egressPlan(undefined, caps, cfg.egressAllow),
          backstopIdleMs: (cfg.idleMinutes + cfg.backstopExtraMinutes) * 60_000,
        },
        policy: () => {
          const p = policy.get();
          return {
            maxCostUsd: p.maxCostUsd,
            backstopIdleMs: (p.idleMinutes + p.backstopExtraMinutes) * 60_000,
          };
        },
        processHolder,
        logger: input.logger,
        retainAfterExec,
        ...(seed ? { seed } : {}),
        ...(input.clock ? { clock: input.clock } : {}),
        ...(input.onLost ? { onLost: input.onLost } : {}),
        activity,
      });
      const orphan = new SandboxOrphanReaper({
        manager,
        // Not at boot: the first sweep waits for startup to settle.
        firstSweepMs: 30_000,
        logger: input.logger,
        ...(input.clock ? { clock: input.clock } : {}),
      });
      orphans.set(name, orphan);
      if (input.startReapers) {
        manager.start();
        idle.push(
          new SandboxIdleReaper({
            manager,
            policy: () => ({ idleMinutes: policy.get().idleMinutes }),
            logger: input.logger,
            ...(input.clock ? { clock: input.clock } : {}),
          }),
        );
        orphan.start();
        startTick();
      }
      managers.set(name, manager);
      return manager;
    })();
    managerBuilds.set(name, build);
    build.catch(() => managerBuilds.delete(name));
    return build;
  }

  const configured = () => [
    ...(cfg.provider !== undefined ? [cfg.provider] : []),
    ...Object.values(cfg.for),
  ];
  const runtime: SandboxRuntime = {
    policy,
    workloads: cfg.workloads,
    seedDir: seed?.options.dir,
    async metrics(only) {
      const l = await openLedger();
      if (only) return only.map((name) => providerMetrics(l, name));
      const names = new Set([
        ...configured(),
        ...l.listByState(ALL_SANDBOX_STATES).map((r) => r.provider),
      ]);
      return [...names].sort().map((name) => providerMetrics(l, name));
    },
    async release(key) {
      // No ledger yet and no file: nothing was ever created, and a release must not create one.
      const path = join(input.dataDir, 'sandboxes.db');
      if (!ledger && !input.ledger && !(await input.storage.exists(path))) return true;
      const row = (await openLedger()).getByKey(key);
      if (!row || row.state === 'destroyed') return true;
      return (await managerFor(row.provider)).release(key, 'destroy');
    },
    postureInput: () => ({
      remote: cfg.remote,
      ...(cfg.provider !== undefined ? { provider: cfg.provider } : {}),
      for: cfg.for,
      ...(cfg.region !== undefined ? { region: cfg.region } : {}),
      ...(cfg.egressAllow !== undefined ? { egressAllow: cfg.egressAllow } : {}),
      known: (name) => input.registry.get(name) !== undefined,
      capabilitiesOf: (name) => providers.get(name)?.capabilities,
      // False only when the built provider said so (e2b: no key in the vault). A provider whose
      // factory failed stays undecided here and refuses at backend build, naming the failure.
      sandboxAvailable: (name) =>
        input.registry.get(name) !== undefined && available.get(name) !== false,
    }),
    primeConfigured: () => runtime.prime(configured()),
    async startConfigured() {
      if (!input.startReapers) return;
      const names = [...new Set(configured())].filter((n) => input.registry.get(n));
      await Promise.all(names.map((name) => managerFor(name)));
    },
    known: (name) => input.registry.get(name) !== undefined,
    async prime(names) {
      const known = [...new Set(names)].filter((n) => input.registry.get(n));
      await Promise.all(
        known.map(async (name) => {
          try {
            const p = await providerFor(name);
            // What the posture's `sandboxAvailable` reads; only priming asks (e2b: a vault check).
            available.set(name, await availableWithin(() => p.isAvailable(), 2000));
          } catch (err) {
            input.logger.warn('sandbox provider could not be built', { name, error: String(err) });
          }
        }),
      );
    },
    capabilitiesOf: (name) => providers.get(name)?.capabilities,
    managerFor,
    backendFor(name) {
      const have = backends.get(name);
      if (have) return have;
      const build = (async () => {
        if (envErrors.length > 0) throw new Error(envErrors.join('; '));
        const manager = await managerFor(name);
        const caps = manager.capabilities;
        // One plan per network policy object (a personality's is loaded once), not one per exec.
        const plans = new WeakMap<NetworkPolicy, EgressPlan>();
        const silent = egressPlan(undefined, caps, cfg.egressAllow);
        const planFor = (net: NetworkPolicy | undefined): EgressPlan => {
          if (!net) return silent;
          const have = plans.get(net);
          if (have) return have;
          const plan = egressPlan(net, caps, cfg.egressAllow);
          plans.set(net, plan);
          return plan;
        };
        return new SandboxExecutionBackend({
          manager,
          env: envRefs,
          secrets: input.secrets,
          holderFor: (key) => holders.get(key),
          egressFor: (p) => planFor(p?.safety?.network),
        });
      })();
      backends.set(name, build);
      build.catch(() => backends.delete(name));
      return build;
    },
    managers: () => [...managers.values()],
    activity,
    boundEnv: envRefs,
    builtManager: (name) => managers.get(name),
    async rows() {
      return (await openLedger()).listByState(ALL_SANDBOX_STATES);
    },
    async row(key) {
      return (await openLedger()).getByKey(key);
    },
    setHolder(key, lease) {
      if (lease === undefined) holders.delete(key);
      else holders.set(key, lease);
    },
    transitioning: () => [...managers.values()].some((m) => m.transitioning()),
    async orphanReaperFor(name) {
      await managerFor(name);
      const reaper = orphans.get(name);
      if (!reaper) throw new Error(`sandbox provider '${name}' has no orphan reaper`);
      return reaper;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      // Builds still in flight finish first (a new build refuses), so each manager and reaper
      // is stopped once and nothing opens after the close.
      await Promise.allSettled([...managerBuilds.values()]);
      if (tick) clearInterval(tick);
      tick = undefined;
      for (const m of managers.values()) m.stop();
      for (const o of orphans.values()) o.stop();
      if (ledger) (await ledger).close?.();
    },
  };
  return runtime;
}
