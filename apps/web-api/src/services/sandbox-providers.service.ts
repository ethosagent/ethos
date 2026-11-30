import { ConsoleLogger } from '@ethosagent/logger';
import type {
  SandboxCapabilities,
  SandboxProviderSettingField,
  SecretsResolver,
  Storage,
} from '@ethosagent/types';
import type { SandboxProviderEntry, SandboxSettingField } from '@ethosagent/web-contracts';
import {
  devSandboxProvidersFromEnv,
  type SandboxCatalogItem,
  sandboxCatalog,
} from '@ethosagent/wiring';
import type { SandboxRuntimeSource } from './sandbox-runtime';

// The provider list behind Settings > Execution > Sandbox and the personality Execution tab
// (plan 08-sandbox-providers Task 0.10, S15): which providers exist, whether each is usable
// right now, and the capabilities the UI disables controls from.
//
// The list itself comes from a `SandboxCatalogSource`, injected through
// `ExecutionServiceOptions.sandboxCatalog`. That option is the seam where composition supplies
// the registry-backed catalog; without one the list is empty and the pane says so.

/** One provider as the catalog reports it: wiring's `SandboxCatalogItem`, one definition. */
export type SandboxCatalogEntry = SandboxCatalogItem;

/** Produces the current catalog. Called per request; wiring's source reuses an answer for 5 s. */
export type SandboxCatalogSource = () => Promise<readonly SandboxCatalogEntry[]>;

/** The catalog of a process that has no sandbox providers wired. */
export const emptySandboxCatalog: SandboxCatalogSource = async () => [];

/** `SandboxCapabilities` onto the wire shape; the typed assignment fails to compile if a field is missing. */
export function toWire(c: SandboxCapabilities): SandboxProviderEntry['capabilities'] {
  return { ...c, regions: typeof c.regions === 'string' ? c.regions : [...c.regions] };
}

/** A declared plugin setting onto the wire shape (its readonly `options` copied). */
export function settingToWire({ options, ...f }: SandboxProviderSettingField): SandboxSettingField {
  return { ...f, ...(options ? { options: [...options] } : {}) };
}

/**
 * The catalog sorted by name. A `dev` provider (the `fake`) is listed only when the process
 * was told so through `devProviders` (`ETHOS_SANDBOX_FAKE=1` at boot, read in apps/ethos): a
 * catalog that includes one without that flag cannot reach the browser through this function.
 * Pinned by `__tests__/services/config-sandbox.service.test.ts` ("lists fake only when the dev flag").
 */
export async function listSandboxProviders(
  catalog: SandboxCatalogSource,
  devProviders: readonly string[],
): Promise<SandboxProviderEntry[]> {
  const entries = await catalog();
  return entries
    .filter((e) => e.source !== 'dev' || devProviders.includes(e.name))
    .map((e) => ({
      name: e.name,
      available: e.available,
      capabilities: toWire(e.capabilities),
      source: e.source,
      offered: e.offered,
      liveVerified: e.liveVerified,
      ...(e.configError !== undefined ? { configError: e.configError } : {}),
      // Plan 08 Wave 3: trust, the stored probe (effective beside declared), declared settings
      // and pricing. The same values `ethos doctor` and `sandboxes.health` show.
      declared: toWire(e.declared),
      trusted: e.trusted,
      probed: e.probed,
      ...(e.probe ? { probe: e.probe } : {}),
      ...(e.version !== undefined ? { version: e.version } : {}),
      ...(e.settings ? { settings: e.settings.map(settingToWire) } : {}),
      ...(e.pricing ? { pricing: e.pricing } : {}),
      ...(e.unclaimedKeys ? { unclaimedKeys: e.unclaimedKeys } : {}),
      ...(e.settingErrors ? { settingErrors: e.settingErrors } : {}),
      // The same numbers `ethos sandbox ls --json` and `ethos doctor` print (plan 08 Task 1.6).
      metrics: {
        workspaces: e.metrics.workspaces,
        restores: e.metrics.restores,
        restoreP50Ms: e.metrics.restoreP50Ms,
        restoreP95Ms: e.metrics.restoreP95Ms,
        pauseRefusals: e.metrics.pauseRefusals,
        downgrades: e.metrics.downgrades,
        seedSnapshots: e.metrics.seedSnapshots,
      },
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The `ExecutionServiceOptions` sandbox fields for this process (plan 08 Task 0.11): the
 * wiring's registry-backed `sandboxCatalog()` (each `isAvailable()` bounded at 2 s by
 * `availableWithin`, so a Settings load cannot hang) and the dev list, `['fake']` only under
 * `ETHOS_SANDBOX_FAKE=1` (`devSandboxProvidersFromEnv`). With `runtime` (the serving process's
 * borrowed `SandboxRuntime`), metrics come from its live ledger and no second handle is opened.
 * Pinned by `__tests__/services/sandbox-catalog-wiring.test.ts` and
 * `__tests__/services/sandbox-runtime-borrow.test.ts`.
 */
export function sandboxCatalogOptions(
  opts: {
    env: Record<string, string | undefined>;
    storage: Storage;
    dataDir: string;
    secrets: SecretsResolver;
  },
  /** The borrowed live runtime (sandbox-runtime.ts): its ledger answers the metrics. */
  runtime?: SandboxRuntimeSource,
): { sandboxCatalog: SandboxCatalogSource; devSandboxProviders: readonly string[] } {
  const devSandboxProviders = devSandboxProvidersFromEnv(opts.env);
  return {
    sandboxCatalog: sandboxCatalog({
      devProviders: devSandboxProviders,
      storage: opts.storage,
      dataDir: opts.dataDir,
      secrets: opts.secrets,
      logger: new ConsoleLogger({ component: 'sandbox-catalog' }),
      // Plugin providers come from the serving loop's registry (plan 08 Wave 3); with no loop
      // bound, only the built-ins are listed.
      plugins: () => runtime?.()?.registry,
      ...(runtime ? { runtime } : {}),
    }),
    devSandboxProviders,
  };
}
