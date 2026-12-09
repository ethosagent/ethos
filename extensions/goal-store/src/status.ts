import type { GoalStatus, GoalStore } from '@ethosagent/types';

// Status writes. Split out of index.ts (re-exported there) to hold the source-size gate.

type StatusExtra = Parameters<GoalStore['updateStatus']>[2];

/** The SET list (and its values, in order) for a status write plus `extra`. */
export function statusAssignments(
  status: GoalStatus,
  extra: StatusExtra,
): { sets: string[]; values: unknown[] } {
  const sets: string[] = ['status = ?'];
  const values: unknown[] = [status];
  // A goal that ends without its work still ended: stamp it unless the caller did, so a reader of
  // `completed_at` (the mission's leftover-file window) never sees NULL on `failed` or `exhausted`.
  // Pinned by __tests__/goal-store.test.ts ("completed_at on a goal that ends without its work").
  if ((status === 'failed' || status === 'exhausted') && extra?.completedAt === undefined) {
    extra = { ...extra, completedAt: Date.now() };
  }
  const columns = [
    ['outputMd', 'output_md'],
    ['outputPartial', 'output_partial'],
    ['errorText', 'error_text'],
    ['completedAt', 'completed_at'],
    ['turnCount', 'turn_count'],
    ['toolCount', 'tool_count'],
    ['tokenCount', 'token_count'],
    ['costUsd', 'cost_usd'],
    ['planMd', 'plan_md'],
    ['verificationLevel', 'verification_level'],
    ['verifiedSha', 'verified_sha'],
  ] as const;
  for (const [key, column] of columns) {
    const value = extra?.[key];
    if (value !== undefined) {
      sets.push(`${column} = ?`);
      values.push(value);
    }
  }
  return { sets, values };
}
