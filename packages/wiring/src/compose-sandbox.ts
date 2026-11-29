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
// Only the manager calls provider lifecycle methods (plan 08 S4,
// extensions/execution-sandbox/src/__tests__/single-owner.test.ts).

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { resolveSandbox, type SandboxConfig, secretRefFromValue } from '@ethosagent/config';
import {
  DefaultSandboxProviderRegistry,
  egressPlan,
  type NetworkPolicy,
  SandboxExecutionBackend,
  SandboxIdleReaper,
  type SandboxLedgerPort,
  SandboxLifecycleManager,
  SandboxOrphanReaper,
  type SandboxRow,
} from '@ethosagent/execution-sandbox';
import { createFakeSandboxProvider } from '@ethosagent/execution-sandbox/testing';
import { SQLiteSandboxLedger } from '@ethosagent/sandbox-ledger';
import type {
  EgressPlan,
  Logger,
  SandboxCapabilities,
  SandboxProvider,
  SandboxProviderRegistry,
  SecretsResolver,
  Storage,
} from '@ethosagent/types';
import type { SandboxPostureInput } from './resolve-execution-posture';
import {
  createSandboxPolicySource,
  SANDBOX_POLICY_TICK_MS,
  type SandboxPolicySource,
} from './sandbox-policy';

/** Providers registered only under a dev flag (plan 08 S5). */
export const DEV_SANDBOX_PROVIDERS = ['fake'] as const;

/** `['fake']` when `ETHOS_SANDBOX_FAKE=1`, else `[]`. Hosts pass their env; wiring reads none. */
export function devSandboxProvidersFromEnv(env: Record<string, string | undefined>): string[] {
  return env.ETHOS_SANDBOX_FAKE === '1' ? ['fake'] : [];
}

/** Register the built-in providers: in Wave 0 only the dev `fake`, and only when flagged. */
export function registerBuiltinSandboxProviders(
  registry: SandboxProviderRegistry,
  opts: { devProviders: readonly string[]; storage: Storage; dataDir: string },
): void {
  if (opts.devProviders.includes('fake') && !registry.get('fake')) {
    registry.register('fake', () =>
      createFakeSandboxProvider({
        mode: 'filesystem',
        egress: 'domain',
        persist: { storage: opts.storage, dataDir: opts.dataDir },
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
}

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
  registry?: SandboxProviderRegistry;
  timeoutMs?: number;
  clock?: () => number;
}): () => Promise<SandboxCatalogItem[]> {
  const clock = opts.clock ?? Date.now;
  let cached: { at: number; list: Promise<SandboxCatalogItem[]> } | undefined;
  const probe = async (name: string, registry: SandboxProviderRegistry) => {
    const factory = registry.get(name);
    if (!factory) return undefined;
    let provider: SandboxProvider;
    try {
      provider = await factory({ config: {}, secrets: opts.secrets, logger: opts.logger });
    } catch (err) {
      opts.logger.warn('sandbox catalog: provider factory failed', { name, error: String(err) });
      return undefined;
    }
    const item: SandboxCatalogItem = {
      name,
      available: await availableWithin(() => provider.isAvailable(), opts.timeoutMs ?? 2000),
      capabilities: provider.capabilities,
      source: (DEV_SANDBOX_PROVIDERS as readonly string[]).includes(name)
        ? 'dev'
        : name.includes('/')
          ? 'plugin'
          : 'builtin',
    };
    return item;
  };
  return () => {
    const now = clock();
    if (cached && now - cached.at < SANDBOX_CATALOG_TTL_MS) return cached.list;
    const registry = opts.registry ?? new DefaultSandboxProviderRegistry();
    registerBuiltinSandboxProviders(registry, opts);
    const list = Promise.all(registry.list().map((name) => probe(name, registry))).then((all) =>
      all.filter((i): i is SandboxCatalogItem => i !== undefined),
    );
    cached = { at: now, list };
    list.catch(() => {
      if (cached?.list === list) cached = undefined;
    });
    return list;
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
}

export interface SandboxRuntime {
  readonly policy: SandboxPolicySource;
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
  /** Stop every heartbeat and reaper, then close the ledger. Backends are the routing's to dispose. */
  dispose(): Promise<void>;
}

const ALL_STATES = [
  'creating',
  'running',
  'hibernating',
  'hibernated',
  'restoring',
  'destroying',
  'destroyed',
  'lost',
  'error',
] as const;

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
  const managers = new Map<string, SandboxLifecycleManager>();
  const managerBuilds = new Map<string, Promise<SandboxLifecycleManager>>();
  const backends = new Map<string, Promise<SandboxExecutionBackend>>();
  const idle: SandboxIdleReaper[] = [];
  const orphans = new Map<string, SandboxOrphanReaper>();
  let ledger: Promise<SandboxLedgerPort & { close?: () => void }> | undefined;
  let tick: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  // Refused up front: a literal value would otherwise be looked up as a ref name.
  const envRefs: Record<string, string> = {};
  const envErrors: string[] = [];
  for (const [name, value] of Object.entries(cfg.env)) {
    const ref = secretRefFromValue(value);
    if (ref === null)
      envErrors.push(`execution.sandbox.env.${name} must be a \${secrets:…} reference`);
    else envRefs[name] = ref;
  }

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
    const built = await factory({ config: {}, secrets: input.secrets, logger: input.logger });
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
          template: cfg.template ?? 'default',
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
        ...(input.clock ? { clock: input.clock } : {}),
        ...(input.onLost ? { onLost: input.onLost } : {}),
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
    postureInput: () => ({
      remote: cfg.remote,
      ...(cfg.provider !== undefined ? { provider: cfg.provider } : {}),
      for: cfg.for,
      ...(cfg.region !== undefined ? { region: cfg.region } : {}),
      ...(cfg.egressAllow !== undefined ? { egressAllow: cfg.egressAllow } : {}),
      known: (name) => input.registry.get(name) !== undefined,
      capabilitiesOf: (name) => providers.get(name)?.capabilities,
      // Wave 0 providers need no credentials; Wave 1 checks the vault per provider.
      sandboxAvailable: (name) => input.registry.get(name) !== undefined,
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
        known.map((name) =>
          providerFor(name).catch((err: unknown) =>
            input.logger.warn('sandbox provider could not be built', { name, error: String(err) }),
          ),
        ),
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
    builtManager: (name) => managers.get(name),
    async rows() {
      return (await openLedger()).listByState(ALL_STATES);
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
