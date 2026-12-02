// Compute rates for cloud sandbox providers (plan 07 D14, plan 08 Task 0.8):
// one table and one estimator, so active sandbox seconds become USD in one
// place. Rates are per vCPU-second and per GiB-second of memory.
//
// `source` says how a rate was obtained: `vendor` (read on the vendor's
// pricing page on `asOf`), `secondary` (a secondary source; flagged until a
// vendor page confirms it), `local` (nothing bills: $0 is the true answer),
// `unknown` (a first-party provider whose rate has not been read on a vendor
// page: Vercel, AgentCore, Fly Machines, plan 08 Wave 2). An `unknown` row,
// like a provider with no row at all (every plugin provider until plan 08
// Task 3.6), prices at $0 with `basis: 'unknown'`, reported once per provider
// per process.

import type { CostEstimate } from './index';

export interface ComputeRate {
  provider: string;
  vcpuSecondUsd: number;
  gibSecondUsd: number;
  asOf: string;
  source: 'vendor' | 'secondary' | 'local' | 'unknown';
  url?: string;
  /** Vendor storage rate, USD per GiB-hour. Informational: `estimateComputeCost` does not apply it. */
  storageGibHourUsd?: number;
  /**
   * Set when the vendor bills something while a box is stopped or archived that this table does
   * not count: the reason and its source URL. `providerHealthNotes`
   * (packages/wiring/src/sandbox-admin.ts) surfaces it in doctor and `sandboxes.health`; pinned by
   * `packages/pricing/src/__tests__/compute.test.ts`.
   */
  unpricedWhileHibernated?: string;
}

const HOUR = 3600;

export const COMPUTE_PRICING: readonly ComputeRate[] = [
  {
    provider: 'e2b',
    vcpuSecondUsd: 0.000014,
    gibSecondUsd: 0.0000045,
    asOf: '2026-11-27',
    source: 'vendor',
    url: 'https://e2b.dev/pricing',
  },
  {
    provider: 'daytona',
    vcpuSecondUsd: 0.0504 / HOUR,
    gibSecondUsd: 0.0162 / HOUR,
    asOf: '2026-11-27',
    source: 'vendor',
    url: 'https://www.daytona.io/pricing',
    storageGibHourUsd: 0.000108,
    unpricedWhileHibernated:
      'storage while stopped or archived is billed by Daytona and not counted (https://www.daytona.io/pricing)',
  },
  {
    // ≈ $0.1419 per physical core-hour; one core is two vCPUs.
    provider: 'modal',
    vcpuSecondUsd: 0.1419 / 2 / HOUR,
    gibSecondUsd: 0.024 / HOUR,
    asOf: '2026-11-27',
    source: 'secondary',
    url: 'https://modal.com/pricing',
  },
  { provider: 'fake', vcpuSecondUsd: 0, gibSecondUsd: 0, asOf: '2026-11-29', source: 'local' },
  // Not read on a vendor page (plan 08 §Research): $0, `basis: 'unknown'`, reported once.
  { provider: 'vercel', vcpuSecondUsd: 0, gibSecondUsd: 0, asOf: '2026-11-29', source: 'unknown' },
  {
    provider: 'agentcore',
    vcpuSecondUsd: 0,
    gibSecondUsd: 0,
    asOf: '2026-11-29',
    source: 'unknown',
  },
  {
    provider: 'fly-machines',
    vcpuSecondUsd: 0,
    gibSecondUsd: 0,
    asOf: '2026-11-29',
    source: 'unknown',
  },
];

export interface ComputeUsage {
  vcpu: number;
  memGiB: number;
  seconds: number;
}

export function findComputeRate(provider: string): ComputeRate | undefined {
  return COMPUTE_PRICING.find((r) => r.provider === provider);
}

/**
 * USD for `usage` on `provider`. `declared` is a plugin provider's own rate
 * (`registerSandboxProvider(name, factory, { pricing })`, plan 08 Task 3.6): it prices a provider
 * the table has no row for, as `priced`; the table wins for a first-party name. Without either,
 * `basis: 'unknown'` at $0.
 */
export function estimateComputeCost(
  provider: string,
  usage: ComputeUsage,
  declared?: Pick<ComputeRate, 'vcpuSecondUsd' | 'gibSecondUsd'>,
): CostEstimate {
  const rate =
    findComputeRate(provider) ??
    (declared ? { ...declared, provider, asOf: '', source: 'vendor' as const } : undefined);
  if (!rate || rate.source === 'unknown') {
    reportUnknownCompute(provider);
    return { costUsd: 0, basis: 'unknown' };
  }
  if (rate.source === 'local') return { costUsd: 0, basis: 'local' };
  const costUsd =
    (usage.vcpu * rate.vcpuSecondUsd + usage.memGiB * rate.gibSecondUsd) * usage.seconds;
  return { costUsd, basis: 'priced' };
}

// One report per unpriced provider per process, through a sink the
// composition root registers (the same shape as `setUnknownModelReporter`).
export type UnknownComputeReporter = (provider: string) => void;

let computeReporter: UnknownComputeReporter | undefined;
const reportedProviders = new Set<string>();

export function setUnknownComputeReporter(fn: UnknownComputeReporter | undefined): void {
  computeReporter = fn;
}

/** Test seam — forget which providers have been reported in this process. */
export function resetUnknownComputeReports(): void {
  reportedProviders.clear();
}

function reportUnknownCompute(provider: string): void {
  const sink = computeReporter;
  if (!sink || reportedProviders.has(provider)) return;
  reportedProviders.add(provider);
  try {
    sink(provider);
  } catch {
    // Fail-open: a throwing sink must never break pricing a workspace.
  }
}
