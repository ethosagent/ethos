// `ethos doctor` — the Execution rows: the docker image check (doctor-decisions.ts)
// and the cloud sandbox section (plan 08 Task 0.13). Split out of doctor.ts.
//
// The sandbox section is silent when no `execution.sandbox.*` provider is set
// and no `sandboxes.db` exists. Otherwise it reports, per configured provider:
// registration, availability (`isAvailable()` bounded at 2 s by
// `availableWithin`), credential presence (masked; Wave 0 providers need
// none), region support; then rows by state, a dry-run orphan count (one
// read-only `list` per provider, no lifecycle call), the count of `lost`
// goal workspaces (a warning when not 0) and whether the dev provider is
// active; with a ledger, the Task 1.6 metrics per provider (`providerMetrics`:
// restore p50/p95, pause refusals, silent downgrades, seed snapshots) and,
// when a provider's snapshots never expire (`snapshotTtlMs: null`, E2B), the
// stated limitation that its seed snapshots stay on the provider until deleted
// there. Doctor never creates `sandboxes.db`. Pinned by
// `__tests__/doctor-sandbox.test.ts`.

import { join } from 'node:path';
import type { EthosConfig } from '@ethosagent/config';
import type { PersonalityConfig } from '@ethosagent/types';
import {
  formatProviderMetrics,
  type SandboxCatalogItem,
  type SandboxDoctorReport,
  type SandboxProviderHealth,
  type SandboxRuntime,
  sandboxHealth,
} from '@ethosagent/wiring';
import { checkDockerSandbox, dockerSandboxLines } from './doctor-decisions';
import { c } from './doctor-shared';

// The report itself is `sandboxHealth` (packages/wiring/src/sandbox-admin.ts), shared with
// the web `sandboxes.health` RPC (plan 08 Task 1.5.4, S17); this file opens and formats.
export type { SandboxDoctorReport, SandboxProviderHealth };

export interface SandboxDoctorDeps {
  devProviders: readonly string[];
  /** Whether `<dataDir>/sandboxes.db` exists; doctor never creates it. */
  ledgerExists(): Promise<boolean>;
  openRuntime(config: EthosConfig | null): Promise<SandboxRuntime>;
  /** The registered providers with `isAvailable()` (bounded) and capabilities; opens no ledger. */
  catalog(): Promise<SandboxCatalogItem[]>;
}

export async function checkSandbox(
  config: EthosConfig | null,
  deps?: SandboxDoctorDeps,
): Promise<SandboxDoctorReport> {
  const d = deps ?? (await realDeps());
  const { resolveSandbox } = await import('@ethosagent/config');
  const cfg = resolveSandbox(config?.executionSandbox);
  const configured = cfg.provider !== undefined || Object.keys(cfg.for).length > 0;
  const hasLedger = await d.ledgerExists();
  if (!configured && !hasLedger) {
    return sandboxHealth({ cfg, devProviders: d.devProviders, catalog: [], rt: undefined });
  }
  const catalog = await d.catalog();
  const rt = hasLedger ? await d.openRuntime(config) : undefined;
  try {
    return await sandboxHealth({ cfg, devProviders: d.devProviders, catalog, rt });
  } finally {
    await rt?.dispose();
  }
}

export function sandboxDoctorLines(r: SandboxDoctorReport): string[] {
  if (!r.shown) return [];
  const out: string[] = [];
  for (const p of r.providers) {
    if (!p.registered) {
      out.push(`  ${c.red}✗${c.reset}  sandbox:     ${p.name} is not registered (exec refused)`);
      continue;
    }
    const ok = p.available ? `${c.green}✓${c.reset}` : `${c.yellow}⚠${c.reset}`;
    out.push(
      `  ${ok}  sandbox:     ${p.name} ${p.available ? 'available' : 'unavailable'} · credentials ${p.credentials} · region ${p.region}`,
    );
    for (const note of p.notes ?? []) {
      out.push(`  ${c.yellow}⚠${c.reset}  ${p.name} ${note}`);
    }
    out.push(...metricLines(p));
  }
  const states = Object.entries(r.rowsByState)
    .map(([s, n]) => `${s} ${n}`)
    .join(', ');
  out.push(`     workspaces:  ${states || 'none'}`);
  out.push(`     orphans:     ${r.orphans === null ? 'no ledger yet' : `${r.orphans} (dry run)`}`);
  if (r.lostGoals > 0) {
    out.push(
      `  ${c.yellow}⚠${c.reset}  ${r.lostGoals} goal workspace(s) lost — their files are gone; see \`ethos sandbox ls\``,
    );
  }
  if (r.devProviderActive) {
    out.push(
      `  ${c.yellow}⚠${c.reset}  dev provider active (ETHOS_SANDBOX_FAKE=1): fake is not a sandbox`,
    );
  }
  return out;
}

function metricLines(p: SandboxProviderHealth): string[] {
  const m = p.metrics;
  if (!m) return [];
  const out = [`     ${formatProviderMetrics(m)}`];
  if (p.snapshotsNeverExpire && m.seedSnapshots > 0) {
    out.push(
      `  ${c.yellow}⚠${c.reset}  ${p.name} seed snapshots never expire on the provider: Ethos stops reusing one after execution.sandbox.snapshotTtlHours but cannot delete it (the provider port has no delete); remove old ones in the provider's console`,
    );
  }
  return out;
}

/** The Config section's execution rows: docker image, then cloud sandboxes. */
export async function executionDoctorLines(
  config: EthosConfig | null,
  personalities: readonly PersonalityConfig[],
): Promise<string[]> {
  return [
    ...dockerSandboxLines(await checkDockerSandbox(config, personalities)),
    ...sandboxDoctorLines(await checkSandbox(config)),
  ];
}

async function realDeps(): Promise<SandboxDoctorDeps> {
  const { ethosDir } = await import('@ethosagent/config');
  const { ConsoleLogger } = await import('@ethosagent/logger');
  const {
    DefaultSandboxProviderRegistry,
    composeSandbox,
    devSandboxProvidersFromEnv,
    registerBuiltinSandboxProviders,
    sandboxCatalog,
  } = await import('@ethosagent/wiring');
  const { getSecretsResolver, getStorage } = await import('../wiring');
  const storage = getStorage();
  const dataDir = ethosDir();
  const devProviders = devSandboxProvidersFromEnv(process.env);
  const secrets = await getSecretsResolver();
  const logger = new ConsoleLogger({ component: 'doctor-sandbox' });
  // One catalog for the whole doctor run, so its 5 s reuse (`SANDBOX_CATALOG_TTL_MS`) applies;
  // `isAvailable()` bounded at 2 s (`availableWithin`, packages/wiring/src/compose-sandbox.ts).
  const catalog = sandboxCatalog({ devProviders, storage, dataDir, secrets, logger });
  return {
    devProviders,
    catalog,
    ledgerExists: async () => (await storage.exists(join(dataDir, 'sandboxes.db'))) === true,
    async openRuntime(config) {
      const registry = new DefaultSandboxProviderRegistry();
      registerBuiltinSandboxProviders(registry, { devProviders, storage, dataDir });
      return composeSandbox({
        sandbox: config?.executionSandbox,
        registry,
        dataDir,
        storage,
        secrets,
        logger,
        startReapers: false,
      });
    },
  };
}
