// Active compute time for one workspace (plan 07 D14). Intervals come from
// the ledger's `sandbox_intervals`; an open interval counts up to `now`.
// Overlapping intervals cannot happen (the ledger refuses a second open
// interval), and the sum refuses them too rather than double-billing.
// Pinned by `__tests__/cost.test.ts`.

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
