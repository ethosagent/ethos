// The Suites tab's Compare picks (G1a minor 4). Pure, so the keep-or-reset
// rule is tested without mounting the selects.

export interface ComparePicks {
  runA?: string | undefined;
  runB?: string | undefined;
}

/**
 * `current` while both picks are still in `runs` (newest first), so a trend
 * refetch never throws away the operator's choice; otherwise the default: the
 * newest run (B) against the one before it (A).
 */
export function comparePicks(
  runs: readonly { runId: string }[],
  current: ComparePicks,
): ComparePicks {
  const listed = (id: string | undefined) => id !== undefined && runs.some((r) => r.runId === id);
  if (listed(current.runA) && listed(current.runB)) return current;
  return { runA: runs[1]?.runId, runB: runs[0]?.runId };
}
