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
//   - Credential proxy (plan 08 Wave 4): with any `execution.sandbox.proxy.<NAME>` enabled, every
//     manager's provider is wrapped in `withCredentialProxy` (execution-sandbox credential-proxy.ts),
//     whose rules resolve `env.<NAME>` per bind; a missing ref throws `SandboxSecretMissingError`.
//     The backend leaves those names out of exec env (`proxied`). A provider that cannot proxy
//     (`credentialProxySupported` false) is refused three times over: the posture
//     (`credential-proxy-unsupported`), the backend build, and the decorator's create/restore.
//     There is no env fallback. Pinned by `__tests__/sandbox-credential-proxy.test.ts`.
// Only the manager calls provider lifecycle methods (plan 08 S4,
// extensions/execution-sandbox/src/__tests__/single-owner.test.ts).

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { resolveSandbox, type SandboxConfig, secretRefFromValue } from '@ethosagent/config';
import { runIsTainted } from '@ethosagent/core';
import {
  ActivityFeed,
  type ActivityReader,
  ALL_SANDBOX_STATES,
  acceptsUnfilteredEgress,
  createSeedEngine,
  credentialProxyRefusalText,
  credentialProxySupported,
  DEPLOYMENT_DEFAULT_TEMPLATE,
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
  SandboxSecretMissingError,
  type SeedEngine,
  withCredentialProxy,
  withEgressGuard,
} from '@ethosagent/execution-sandbox';
import { estimateComputeCost } from '@ethosagent/pricing';
import { SQLiteSandboxLedger } from '@ethosagent/sandbox-ledger';
import type {
  CredentialProxyRule,
  EgressPlan,
  Logger,
  SandboxCapabilities,
  SandboxProvider,
  SandboxProviderRegistry,
  SandboxWorkloadKind,
  SecretsResolver,
  Storage,
} from '@ethosagent/types';
import { workloadKindOf } from '@ethosagent/types';
import type { SandboxPostureInput } from './resolve-execution-posture';
import { availableWithin } from './sandbox-catalog';
import {
  createSandboxPolicySource,
  SANDBOX_POLICY_TICK_MS,
  type SandboxPolicySource,
} from './sandbox-policy';
import { type BuiltSandboxProvider, buildSandboxProvider } from './sandbox-provider-build';
import { hostRefResolver } from './sandbox-seed-resolver';
import { guardedSandboxProviderRegistry } from './sandbox-trust-gate';

export {
  DEV_FAKE_SEED_COMMIT,
  DEV_FAKE_SEED_URL,
  DEV_SANDBOX_PROVIDERS,
  devSandboxProvidersFromEnv,
  registerBuiltinSandboxProviders,
} from './sandbox-builtins';
export {
  availableWithin,
  readSandboxMetrics,
  SANDBOX_CATALOG_TTL_MS,
  type SandboxCatalogItem,
  sandboxCatalog,
} from './sandbox-catalog';
export type { SandboxProviderMetrics };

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
  /** `run` the startup probe when no stored result answers (default with reapers), or only `read` one. */
  probe?: 'run' | 'read';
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
  /**
   * Every registered provider, plugin ones included, trusted or not: what the Settings catalog
   * lists. The runtime itself resolves only through the trust gate (`guardedSandboxProviderRegistry`).
   */
  readonly registry: SandboxProviderRegistry;
  /** The built provider's stored probe and why it is not offered, once built (plan 08 S13). */
  probeOf(name: string): Pick<BuiltSandboxProvider, 'probe' | 'probeFailure'> | undefined;
  /** The goal run lease that holds a key, when a goal holds it. */
  setHolder(key: string, lease: string | undefined): void;
  /** The lease `setHolder` recorded for a key (what `holderFor` hands every exec), if any. */
  holderOf(key: string): string | undefined;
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
  /** The enabled `execution.sandbox.proxy.<NAME>` bindings: names and hosts only, never values. */
  readonly proxied: ReadonlyArray<{ name: string; hosts: readonly string[] }>;
  /** Whether a built provider can proxy (`credentialProxySupported`); undefined until built. */
  credentialProxyOf(name: string): boolean | undefined;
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
  // Every build, prime, probe and manager resolves through the trust gate (S14).
  const registry = guardedSandboxProviderRegistry(input.registry, () => cfg.trustedPlugins);
  const providers = new Map<string, SandboxProvider>();
  const built = new Map<string, BuiltSandboxProvider>();
  const providerBuilds = new Map<string, Promise<SandboxProvider>>();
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

  // Credential proxy entries (Wave 4). A refused entry refuses the backend: never back to env.
  const proxied: Array<{ name: string; hosts: string[]; header: string; prefix: string }> = [];
  for (const [name, p] of Object.entries(cfg.proxy)) {
    if (p.error !== undefined) envErrors.push(p.error);
    else if (p.enabled) proxied.push({ name, hosts: p.hosts, header: p.header, prefix: p.prefix });
  }
  const proxiedNames = new Set(proxied.map((p) => p.name));
  const proxyRules = async (): Promise<CredentialProxyRule[]> =>
    Promise.all(
      proxied.map(async (p) => {
        const ref = envRefs[p.name];
        const value = ref === undefined ? null : await input.secrets.get(ref);
        if (value === null || value === undefined) {
          throw new SandboxSecretMissingError(p.name, ref ?? `execution.sandbox.env.${p.name}`);
        }
        return { name: p.name, hosts: p.hosts, header: p.header, value: `${p.prefix}${value}` };
      }),
    );
  const proxyRefusal = (name: string): string | undefined => {
    const p = providers.get(name);
    if (proxied.length === 0 || !p || credentialProxySupported(p)) return undefined;
    const names = proxied.map((x) => `execution.sandbox.proxy.${x.name}`).join(', ');
    return `${names} is enabled and ${credentialProxyRefusalText(name)}; the secret is never put in the box env instead`;
  };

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
      // Only when missing: a replay arm's storage may not write the state dir itself.
      if (!(await input.storage.exists(input.dataDir))) await input.storage.mkdir(input.dataDir);
      return new SQLiteSandboxLedger(join(input.dataDir, 'sandboxes.db'));
    })();
    return ledger;
  };

  // Trust gate, declared settings, factory, then the startup probe (sandbox-provider-build.ts).
  function providerFor(name: string): Promise<SandboxProvider> {
    const have = providerBuilds.get(name);
    if (have) return have;
    const build = buildSandboxProvider(name, {
      registry,
      cfg,
      secrets: input.secrets,
      logger: input.logger,
      ledger: openLedger,
      probe: input.probe ?? (input.startReapers ? 'run' : 'read'),
      available: (p) => availableWithin(() => p.isAvailable(), 2000),
    }).then((b) => {
      built.set(name, b);
      providers.set(name, b.provider);
      return b.provider;
    });
    providerBuilds.set(name, build);
    build.catch(() => providerBuilds.delete(name));
    return build;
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
      const raw = await providerFor(name);
      // Raw -> probe view (providerFor) -> egress guard -> credential proxy. The guard refuses an
      // egress `none` provider (probe-downgraded or declared) without the operator's opt-in.
      const guarded = withEgressGuard(raw, {
        acceptUnfiltered: acceptsUnfilteredEgress(cfg.providers[name]),
      });
      // Wrapped whenever a binding is proxied; on a provider that cannot proxy, the decorator
      // refuses every create and restore before the provider is called.
      const provider =
        proxied.length > 0 ? withCredentialProxy(guarded, { rules: proxyRules }) : guarded;
      const failure = built.get(name)?.probeFailure;
      if (failure) throw new Error(`sandbox provider '${name}' is not offered: probe ${failure}`);
      const caps = provider.capabilities;
      const rate = built.get(name)?.registration?.pricing;
      // `execution.sandbox.retainHours` is also the archive hint (SandboxSpec.archiveAfterMs); 0 sends none.
      const retainMs = policy.get().retainHours * 3_600_000;
      // Snapshot after each exec only where the provider's idle backstop would otherwise lose the
      // box (checkpoint.ts); `snapshotOnExecEnd: 'false'` is the operator's opt-out. Default-on only
      // where the field is declared with a default: first-party `modal`. Any other provider (a
      // plugin has no such field, `pluginSandboxProviderConfig`) needs the field set explicitly.
      const execEndSetting = cfg.providers[name]?.snapshotOnExecEnd;
      const checkpointOnExecEnd =
        (execEndSetting === undefined ? name === 'modal' : execEndSetting !== 'false') &&
        caps.snapshot &&
        caps.idleBackstop === 'terminate';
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
          ...(retainMs > 0 ? { archiveAfterMs: retainMs } : {}),
        },
        checkpointOnExecEnd,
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
        // A plugin's declared rate (Task 3.6); first-party rows still come from COMPUTE_PRICING.
        ...(rate ? { price: (p, u) => estimateComputeCost(p, u, rate).costUsd } : {}),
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
      known: (name) => registry.registered(name),
      trusted: (name) => registry.trusted(name),
      probeFailure: (name) => built.get(name)?.probeFailure,
      credentialProxyRefusal: proxyRefusal,
      capabilitiesOf: (name) => providers.get(name)?.capabilities,
      // False only when the built provider said so (e2b: no key in the vault). A provider whose
      // factory failed stays undecided here and refuses at backend build, naming the failure.
      sandboxAvailable: (name) => registry.get(name) !== undefined && available.get(name) !== false,
    }),
    primeConfigured: () => runtime.prime(configured()),
    async startConfigured() {
      if (!input.startReapers) return;
      const names = [...new Set(configured())].filter((n) => registry.get(n));
      await Promise.all(names.map((name) => managerFor(name)));
    },
    known: (name) => registry.get(name) !== undefined,
    registry: input.registry,
    probeOf: (name) => built.get(name),
    async prime(names) {
      const known = [...new Set(names)].filter((n) => registry.get(n) && !available.has(n));
      await Promise.all(
        known.map(async (name) => {
          try {
            const p = await providerFor(name);
            // What the posture's `sandboxAvailable` reads; only priming asks (e2b: a vault check),
            // unless the build already asked before its probe run (`BuiltSandboxProvider.available`).
            const asked = built.get(name)?.available;
            available.set(name, asked ?? (await availableWithin(() => p.isAvailable(), 2000)));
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
        const unproxied = proxyRefusal(name);
        if (unproxied) throw new Error(`credential-proxy-unsupported: ${unproxied}`);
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
          ...(proxiedNames.size > 0 ? { proxied: proxiedNames } : {}),
          secrets: input.secrets,
          holderFor: (key) => holders.get(key),
          egressFor: (p) => planFor(p?.safety?.network),
          // A tainted run's execs get no plain binding (backend.ts; sandbox-downgrade.test.ts).
          runTainted: runIsTainted,
        });
      })();
      backends.set(name, build);
      build.catch(() => backends.delete(name));
      return build;
    },
    managers: () => [...managers.values()],
    activity,
    boundEnv: envRefs,
    proxied: proxied.map(({ name, hosts }) => ({ name, hosts })),
    credentialProxyOf: (name) => {
      const p = providers.get(name);
      return p ? credentialProxySupported(p) : undefined;
    },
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
    holderOf: (key) => holders.get(key),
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
