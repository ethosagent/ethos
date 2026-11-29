// When a workspace is destroyed once its work ends (plan 08 S10, O3). Pure;
// the orphan reaper enforces the resulting `retain_until` every 15 minutes.
// Pinned by `__tests__/retention.test.ts`.

import type { SandboxWorkloadKind } from '@ethosagent/types';

export type GoalEndStatus = 'completed' | 'exhausted' | 'failed' | 'cancelled' | 'interrupted';

export interface RetentionInput {
  kind: SandboxWorkloadKind;
  /** A goal's terminal status; `last-exec` for chat/jobs/evals; `case-end` for an eval's case end. */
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
  // An eval's case end destroys now; an eval run with no case-end hook (lab, evolve) falls back
  // to the chat/job rule after each exec, so its workspace still ends at the orphan reaper.
  if (kind === 'evals' && status === 'case-end') return { action: 'destroy', destroyAt: at };
  const factor = status === 'cancelled' || status === 'interrupted' ? 7 : 1;
  const retainMs = Math.max(0, input.retainHours) * factor * HOUR_MS;
  if (retainMs === 0) return { action: 'destroy', destroyAt: at };
  const parkNow = kind === 'goals' && status !== 'completed';
  return { action: parkNow ? 'hibernate' : 'keep', destroyAt: at + retainMs };
}
