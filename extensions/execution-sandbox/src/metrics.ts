// Per-provider sandbox metrics (plan 08 Task 1.6), read from the ledger the
// manager writes: restore p50/p95 (successful `restore` events), pause
// refusals (failed `hibernate` events other than a vanished box) and silent
// downgrades (`downgrade` events: a memory hibernate performed as filesystem,
// or a memory restore that lost its processes; `SandboxLifecycleManager`
// records both). Read only. `ethos sandbox ls --json`, `ethos doctor` and the
// `execution.sandboxProviders` RPC report these same numbers. Pinned by
// `__tests__/metrics.test.ts`.

import type { SandboxLedgerPort } from './ledger-port';

export interface SandboxProviderMetrics {
  provider: string;
  /** Ledger rows not yet destroyed. */
  workspaces: number;
  /** Successful restores, the sample behind the percentiles. */
  restores: number;
  restoreP50Ms: number | null;
  restoreP95Ms: number | null;
  pauseRefusals: number;
  downgrades: number;
  /** Seed snapshot rows the ledger still holds (expired rows count until the reaper forgets them). */
  seedSnapshots: number;
}

/** Nearest-rank percentile; null for no samples. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? null;
}

export function providerMetrics(
  ledger: Pick<SandboxLedgerPort, 'providerStats'>,
  provider: string,
): SandboxProviderMetrics {
  const s = ledger.providerStats(provider);
  return {
    provider,
    workspaces: s.workspaces,
    restores: s.restoreDurationsMs.length,
    restoreP50Ms: percentile(s.restoreDurationsMs, 50),
    restoreP95Ms: percentile(s.restoreDurationsMs, 95),
    pauseRefusals: s.pauseRefusals,
    downgrades: s.downgrades,
    seedSnapshots: s.seedSnapshots,
  };
}

/**
 * One provider's metrics as one line of text, without the provider name: the ONE wording
 * `ethos sandbox ls` and `ethos doctor` print (apps/ethos/src/commands/sandbox.ts,
 * doctor-sandbox.ts). Pinned by `__tests__/metrics.test.ts` ("formatProviderMetrics").
 */
export function formatProviderMetrics(m: SandboxProviderMetrics): string {
  const ms = (v: number | null) => (v === null ? '-' : `${v} ms`);
  return `restore p50 ${ms(m.restoreP50Ms)} · p95 ${ms(m.restoreP95Ms)} (${m.restores}) · pause refusals ${m.pauseRefusals} · downgrades ${m.downgrades} · seed snapshots ${m.seedSnapshots}`;
}
