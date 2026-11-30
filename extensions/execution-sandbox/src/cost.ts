// Active compute time for one workspace (plan 07 D14). Intervals come from
// the ledger's `sandbox_intervals`; an open interval counts up to `now`.
// Overlapping intervals cannot happen (the ledger refuses a second open
// interval), and the sum refuses them too rather than double-billing.
// Pinned by `__tests__/cost.test.ts`.

import { type ComputeUsage, estimateComputeCost } from '@ethosagent/pricing';

export interface ActiveInterval {
  startedAt: number;
  endedAt: number | null;
}

export class SandboxIntervalOverlapError extends Error {
  readonly code = 'SANDBOX_INTERVAL_OVERLAP';
  constructor(message: string) {
    super(message);
    this.name = 'SandboxIntervalOverlapError';
  }
}

export function activeSeconds(intervals: readonly ActiveInterval[], now: number): number {
  const sorted = [...intervals].sort((a, b) => a.startedAt - b.startedAt);
  let total = 0;
  let prevEnd = Number.NEGATIVE_INFINITY;
  for (const iv of sorted) {
    if (iv.startedAt < prevEnd) {
      throw new SandboxIntervalOverlapError(
        `sandbox intervals overlap at ${iv.startedAt} (previous ends ${prevEnd})`,
      );
    }
    const end = iv.endedAt ?? now;
    total += Math.max(0, end - iv.startedAt);
    prevEnd = iv.endedAt ?? Number.POSITIVE_INFINITY;
  }
  return total / 1000;
}

/**
 * Compute spend over a workspace's intervals, each priced at its own shape (`vcpu`, `memoryMb`);
 * `price` defaults to `estimateComputeCost`. Refuses overlapping intervals (`activeSeconds`).
 * The body of `SandboxLifecycleManager.workspaceCostUsd` (manager.ts).
 */
export function intervalsCostUsd(
  intervals: ReadonlyArray<ActiveInterval & { vcpu: number; memoryMb: number }>,
  now: number,
  provider: string,
  price: (provider: string, usage: ComputeUsage) => number = (p, u) =>
    estimateComputeCost(p, u).costUsd,
): number {
  activeSeconds(intervals, now);
  let sum = 0;
  for (const iv of intervals) {
    const seconds = Math.max(0, (iv.endedAt ?? now) - iv.startedAt) / 1000;
    sum += price(provider, { vcpu: iv.vcpu, memGiB: iv.memoryMb / 1024, seconds });
  }
  return sum;
}
