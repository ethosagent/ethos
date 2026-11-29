// When a workspace is destroyed once its work ends (plan 08 S10, O3). Pure;
// the orphan reaper enforces the resulting `retain_until` every 15 minutes.
// Pinned by `__tests__/retention.test.ts`.

import type { SandboxWorkloadKind } from '@ethosagent/types';

export type GoalEndStatus = 'completed' | 'exhausted' | 'failed' | 'cancelled' | 'interrupted';

export interface RetentionInput {
  kind: SandboxWorkloadKind;
  /** A goal's terminal status; `last-exec` for chat/jobs; `case-end` for evals. */
  status: GoalEndStatus | 'last-exec' | 'case-end';
  retainHours: number;
  /** When the work ended (or the last exec ran). */
  at: number;
}

export interface RetentionDecision {
  /** `keep` leaves the box to the idle reaper; `hibernate` parks it now; `destroy` ends it now. */
  action: 'keep' | 'hibernate' | 'destroy';
  destroyAt: number;
}

const HOUR_MS = 3_600_000;

export function retentionFor(input: RetentionInput): RetentionDecision {
  const { kind, status, at } = input;
  if (kind === 'evals') return { action: 'destroy', destroyAt: at };
  const factor = status === 'cancelled' || status === 'interrupted' ? 7 : 1;
  const retainMs = Math.max(0, input.retainHours) * factor * HOUR_MS;
  if (retainMs === 0) return { action: 'destroy', destroyAt: at };
  const parkNow = kind === 'goals' && status !== 'completed';
  return { action: parkNow ? 'hibernate' : 'keep', destroyAt: at + retainMs };
}
