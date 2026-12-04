// The provider catalog behind `execution.sandboxProviders` (Settings), `ethos doctor` and
// `sandboxes.health` (plan 08 Tasks 0.10, 1.6; Wave 3), out of compose-sandbox.ts for the size
// gate. Each provider is built from its factory in a private registry and asked `isAvailable()`
// within 2 s, all in parallel; the answer is reused for `SANDBOX_CATALOG_TTL_MS`.
//
// Wave 3 adds, per provider: whether the trust gate lets it resolve (`trusted`; an untrusted
// plugin provider is built only to read its declared capabilities: never `isAvailable()`, never
// probed, never run), its declared Settings fields and compute rate (plugin-declared), what the
// plugin's saved keys amount to (unclaimed keys, refused values), and its stored probe with the
// `effective` capabilities beside the `declared` ones. The catalog never runs a probe: it reads
// `provider_probes` (read-only; a missing `sandboxes.db` is never created). Pinned by
// `__tests__/compose-sandbox.test.ts` ("catalog") and `__tests__/sandbox-catalog-plugin.test.ts`.

import { join } from 'node:path';
import {
  parseConfigYaml,
  pluginSandboxProviderConfig,
  type ResolvedSandboxConfig,
  resolveSandbox,
  sandboxPluginOf,
  sandboxProviderFactoryConfig,
} from '@ethosagent/config';
import {
  DefaultSandboxProviderRegistry,
  effectiveCapabilities,
  type ProviderProbeResult,
  providerMetrics,
  type SandboxLedgerPort,
  type SandboxProviderMetrics,
  storedProbeFor,
} from '@ethosagent/execution-sandbox';
import { SQLiteSandboxLedger } from '@ethosagent/sandbox-ledger';
import type {
  Logger,
  SandboxCapabilities,
  SandboxProvider,
  SandboxProviderFactory,
  SandboxProviderPricing,
  SandboxProviderRegistry,
  SandboxProviderSettingField,
  SecretsResolver,
  Storage,
} from '@ethosagent/types';
import type { SandboxRuntime } from './compose-sandbox';
import { builtinFacts, DEV_SANDBOX_PROVIDERS, registerSandboxBuiltins } from './sandbox-builtins';
import { probes, UNVERSIONED } from './sandbox-provider-build';
import { sandboxProviderTrusted } from './sandbox-trust-gate';

/** One provider as the Settings catalog reports it (`SandboxCatalogEntry`, apps/web-api). */
export interface SandboxCatalogItem {
  name: string;
  available: boolean;
  /** Effective: `declared` with the stored probe's downgrades applied (`effectiveCapabilities`). */
  capabilities: SandboxCapabilities;
  /** What the adapter declares, before the probe. */
  declared: SandboxCapabilities;
  source: 'builtin' | 'dev' | 'plugin';
  /** May be the active provider (`BuiltinSandboxProvider.offered`); false = listed, refused as active. */
  offered: boolean;
  /** Has run against the real vendor (`BuiltinSandboxProvider.liveVerified`); the dev fake needs no vendor. */
  liveVerified: boolean;
  /** Passes the plugin trust gate (`execution.sandbox.trustedPlugins`); true for every built-in. */
  trusted: boolean;
  /** Restore percentiles, refusals, downgrades and seed snapshots (Task 1.6, `providerMetrics`). */
  metrics: SandboxProviderMetrics;
  /**
   * Why the factory refused the saved `execution.sandbox.providers.<name>.*` (a bad hand-edited
   * value). The entry is then `available: false` with the capabilities of the provider's defaults,
   * so Settings still lists it and the operator can fix the key.
   */
  configError?: string;
  /** The stored startup probe for this provider's version; absent when none applies or ran yet. */
  probe?: ProviderProbeResult;
  /** Whether the probe applies (every plugin provider; first-party under `probe: true`). */
  probed: boolean;
  /** The plugin's package version (the probe's cache key). */
  version?: string;
  /** A plugin provider's declared Settings fields (Task 3.4). */
  settings?: SandboxProviderSettingField[];
  /** A plugin provider's declared compute rate (Task 3.6), shown as "plugin-declared". */
  pricing?: SandboxProviderPricing;
  /** Saved plugin keys the plugin did not declare. */
  unclaimedKeys?: string[];
  /** Saved plugin values its declared fields refused. */
  settingErrors?: string[];
}

/**
 * Per-provider metrics from `<dataDir>/sandboxes.db`, opened read-only in effect: a missing
 * file reports zeros and is never created. The reader behind `ethos sandbox ls --json`; the
 * catalog reads the same numbers with its probes in one open (`readCatalogLedger`). With
 * `runtime`, its live ledger answers and no second handle is opened.
 */
export async function readSandboxMetrics(opts: {
  storage: Storage;
  dataDir: string;
  providers: readonly string[];
  runtime?: Pick<SandboxRuntime, 'metrics'>;
}): Promise<SandboxProviderMetrics[]> {
  if (opts.runtime) return opts.runtime.metrics(opts.providers);
  return withLedger(
    opts,
    (l) => opts.providers.map((p) => providerMetrics(l, p)),
    () => opts.providers.map((p) => providerMetrics(EMPTY_LEDGER, p)),
  );
}

/**
 * One catalog refresh's ledger read, in one open of `sandboxes.db` (read-only like the metrics):
 * every listed provider's metrics (the live runtime's ledger when there is one) and each probed
 * item's stored probe for its version and declared claims (`storedProbeFor`).
 */
async function readCatalogLedger(
  opts: { storage: Storage; dataDir: string },
  names: readonly string[],
  items: readonly Described[],
  live: Pick<SandboxRuntime, 'metrics'> | undefined,
): Promise<{ metrics: SandboxProviderMetrics[]; probes: Map<string, ProviderProbeResult> }> {
  const probes = new Map<string, ProviderProbeResult>();
  const probed = items.filter((i) => i.probed);
  const readProbes = (l: Pick<SandboxLedgerPort, 'providerProbe'>) => {
    for (const i of probed) {
      const p = storedProbeFor(l, i.name, i.version ?? UNVERSIONED, i.declared);
      if (p) probes.set(i.name, p);
    }
  };
  if (live) {
    const metrics = await live.metrics(names);
    if (probed.length > 0) await withLedger(opts, readProbes, () => undefined);
    return { metrics, probes };
  }
  return withLedger(
    opts,
    (l) => {
      readProbes(l);
      return { metrics: names.map((p) => providerMetrics(l, p)), probes };
    },
    () => ({ metrics: names.map((p) => providerMetrics(EMPTY_LEDGER, p)), probes }),
  );
}

async function withLedger<T>(
  opts: { storage: Storage; dataDir: string },
  read: (l: SandboxLedgerPort) => T,
  none: () => T,
): Promise<T> {
  const path = join(opts.dataDir, 'sandboxes.db');
  if (!(await opts.storage.exists(path))) return none();
  const ledger = new SQLiteSandboxLedger(path);
  try {
    return read(ledger);
  } finally {
    ledger.close();
  }
}

export const EMPTY_LEDGER: Pick<SandboxLedgerPort, 'providerStats'> = {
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

export interface SandboxCatalogOptions {
  devProviders: readonly string[];
  storage: Storage;
  dataDir: string;
  secrets: SecretsResolver;
  logger: Logger;
  /**
   * Extra factories (a test's) listed beside the built-ins. They are copied into the catalog's
   * own registry: the catalog never takes, or writes to, a runtime registry, so a provider it
   * lists but does not offer (Fly Machines) can never reach a runtime through it.
   */
  providers?: Readonly<Record<string, SandboxProviderFactory>>;
  /** Where plugin providers come from (the loop's registry): its `<pluginId>/<name>` entries are copied, with their registrations. */
  plugins?: () => SandboxProviderRegistry | undefined;
  timeoutMs?: number;
  clock?: () => number;
  /** The process's live runtime, when it has one: its ledger answers the metrics. */
  runtime?: () => Pick<SandboxRuntime, 'metrics'> | undefined;
}

/** What `describe` knows; the ledger read adds the stored probe, effective capabilities and metrics. */
type Described = Omit<SandboxCatalogItem, 'metrics' | 'capabilities' | 'probe'> & {
  /** The adapter implements `bindCredentialProxy` (Wave 4): the effective flag needs both. */
  bindable: boolean;
};

/** Copy `from`'s plugin (`<pluginId>/<name>`) providers into `into`, with their registrations. */
function copyPluginProviders(
  from: SandboxProviderRegistry | undefined,
  into: SandboxProviderRegistry,
): void {
  for (const name of from?.list() ?? []) {
    const factory = from?.get(name);
    if (sandboxPluginOf(name) !== undefined && factory && !into.get(name)) {
      into.register(name, factory, from?.describe?.(name));
    }
  }
}

export function sandboxCatalog(opts: SandboxCatalogOptions): () => Promise<SandboxCatalogItem[]> {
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
  const describe = async (
    name: string,
    registry: SandboxProviderRegistry,
    saved: ResolvedSandboxConfig,
  ): Promise<Described | undefined> => {
    const factory = registry.get(name);
    if (!factory) return undefined;
    const registration = registry.describe?.(name);
    const settings = registration?.settings ? [...registration.settings] : undefined;
    const build = (config: Readonly<Record<string, string>>) =>
      factory({ config, secrets: opts.secrets, logger: opts.logger });
    let provider: SandboxProvider;
    let configError: string | undefined;
    try {
      provider = await build(sandboxProviderFactoryConfig(saved, name, settings));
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
      : sandboxPluginOf(name) !== undefined
        ? 'plugin'
        : 'builtin';
    const facts = builtinFacts(name);
    const trusted = sandboxProviderTrusted(name, saved.trustedPlugins);
    const plugin =
      source === 'plugin'
        ? pluginSandboxProviderConfig(name, settings, saved.providers[name])
        : undefined;
    return {
      name,
      // An untrusted plugin is never asked: `isAvailable()` is the first call that may dial out.
      available:
        trusted &&
        configError === undefined &&
        (await availableWithin(() => provider.isAvailable(), opts.timeoutMs ?? 2000)),
      declared: provider.capabilities,
      bindable: typeof provider.bindCredentialProxy === 'function',
      source,
      offered: facts.offered,
      liveVerified: source === 'dev' ? true : facts.liveVerified,
      trusted,
      probed: probes(name, saved),
      ...(registration?.version !== undefined ? { version: registration.version } : {}),
      ...(settings ? { settings } : {}),
      ...(registration?.pricing ? { pricing: registration.pricing } : {}),
      ...(plugin && plugin.unclaimed.length > 0 ? { unclaimedKeys: plugin.unclaimed } : {}),
      ...(plugin && plugin.errors.length > 0 ? { settingErrors: plugin.errors } : {}),
      ...(configError !== undefined ? { configError } : {}),
    };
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
    copyPluginProviders(opts.plugins?.(), registry);
    registerSandboxBuiltins(registry, opts, true);
    const names = registry.list();
    const live = opts.runtime?.();
    const list = savedSandbox()
      .then((saved) => Promise.all(names.map((name) => describe(name, registry, saved))))
      .then(async (all) => {
        const items = all.filter((i): i is Described => i !== undefined);
        const { metrics, probes } = await readCatalogLedger(opts, names, items, live).catch(
          (err: unknown) => {
            opts.logger.warn('sandbox catalog: sandboxes.db did not read', { error: String(err) });
            return { metrics: [], probes: new Map<string, ProviderProbeResult>() };
          },
        );
        return items.map(({ bindable, ...i }) => {
          const probe = probes.get(i.name);
          const effective = effectiveCapabilities(i.declared, probe);
          return {
            ...i,
            // Effective = the claim and the port method (`credentialProxySupported`, Wave 4).
            capabilities: { ...effective, credentialProxy: effective.credentialProxy && bindable },
            ...(probe ? { probe } : {}),
            metrics:
              metrics.find((m) => m.provider === i.name) ?? providerMetrics(EMPTY_LEDGER, i.name),
          };
        });
      });
    cached = { at: now, list };
    list.catch(() => {
      if (cached?.list === list) cached = undefined;
    });
    return list;
  };
}
