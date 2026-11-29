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
import { type PersonalityConfig, workloadKindOf } from '@ethosagent/types';
import {
  formatProviderMetrics,
  type SandboxCatalogItem,
  type SandboxProviderMetrics,
  type SandboxRuntime,
} from '@ethosagent/wiring';
import { checkDockerSandbox, dockerSandboxLines } from './doctor-decisions';
import { c } from './doctor-shared';

export interface SandboxProviderHealth {
  name: string;
  registered: boolean;
  /** `null` when not registered (nothing to ask). */
  available: boolean | null;
  credentials: string;
  region: string;
  /** From the ledger; absent when there is none yet. */
  metrics?: SandboxProviderMetrics;
  /** The provider keeps snapshots until deleted (`capabilities.snapshotTtlMs === null`). */
  snapshotsNeverExpire?: boolean;
}

export interface SandboxDoctorReport {
  /** False → the section prints nothing. */
  shown: boolean;
  devProviderActive: boolean;
  providers: SandboxProviderHealth[];
  rowsByState: Record<string, number>;
  /** Boxes the orphan reaper would destroy; `null` when there is no ledger yet. */
  orphans: number | null;
  lostGoals: number;
}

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
  const names = [...new Set([...(cfg.provider ? [cfg.provider] : []), ...Object.values(cfg.for)])];
  const hasLedger = await d.ledgerExists();
  const empty: SandboxDoctorReport = {
    shown: false,
    devProviderActive: d.devProviders.length > 0,
    providers: [],
    rowsByState: {},
    orphans: null,
    lostGoals: 0,
  };
  if (names.length === 0 && !hasLedger) return empty;
  const catalog = new Map((await d.catalog()).map((e) => [e.name, e]));
  const rt = hasLedger ? await d.openRuntime(config) : undefined;
  try {
    const rows = rt ? await rt.rows() : [];
    const metrics = new Map((rt ? await rt.metrics() : []).map((m) => [m.provider, m]));
    const rowsByState: Record<string, number> = {};
    for (const r of rows) rowsByState[r.state] = (rowsByState[r.state] ?? 0) + 1;
    const providers: SandboxProviderHealth[] = [];
    let orphans: number | null = hasLedger ? 0 : null;
    for (const name of new Set([...names, ...rows.map((r) => r.provider)])) {
      const entry = catalog.get(name);
      if (!entry) {
        providers.push({
          name,
          registered: false,
          available: null,
          credentials: '-',
          region: '-',
        });
        continue;
      }
      const regions = entry.capabilities.regions;
      const pinnable =
        regions === 'operator' || (Array.isArray(regions) && regions.includes(cfg.region ?? ''));
      const m = metrics.get(name);
      providers.push({
        name,
        registered: true,
        available: entry.available,
        ...(m ? { metrics: m } : {}),
        snapshotsNeverExpire: entry.capabilities.snapshotTtlMs === null,
        credentials: 'none required',
        region:
          cfg.region === undefined
            ? 'not pinned'
            : `${cfg.region}: ${pinnable ? 'supported' : 'NOT supported (exec refused)'}`,
      });
      if (rt && orphans !== null) {
        const plan = await (await rt.orphanReaperFor(name)).sweep({ dryRun: true });
        orphans += plan.destroyOrphans.length;
      }
    }
    const lostGoals = rows.filter(
      (r) => r.state === 'lost' && workloadKindOf(r.workspaceKey) === 'goals',
    ).length;
    return { ...empty, shown: true, providers, rowsByState, orphans, lostGoals };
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
  return {
    devProviders,
    // `isAvailable()` bounded at 2 s (`availableWithin`, packages/wiring/src/compose-sandbox.ts).
    catalog: () => sandboxCatalog({ devProviders, storage, dataDir, secrets, logger })(),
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
