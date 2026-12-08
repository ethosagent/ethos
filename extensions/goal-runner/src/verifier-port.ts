// How the goal runner reaches the verifier-first machinery without importing it.
//
// `@ethosagent/goal-verifier` sits beside this package, not below it, so the runner declares the
// port it needs structurally (the same pattern as `CheckJudge` in ./judge) and wiring binds the
// concrete verifier to it. With no port wired, or the verifier mode off, the runner behaves exactly
// as it did before verifier-first goals (pinned by __tests__/approval-park.test.ts, "no verifier").

import type { ApprovalTier, Goal, Verdict, VerificationLevel } from '@ethosagent/types';

/** Why a goal skipped the approval step; recorded as `checks_drafted { skipped }`. */
export type GoalVerifierSkipReason = 'small' | 'creator' | 'origin';

/**
 * What the runner does after a successful planning turn.
 * - `park`: the drafted checks need a person; the goal parks in `awaiting_approval`.
 * - `skip`: nothing is owed. With a `reason` it is recorded as `checks_drafted { skipped }`; with none
 *   (verifier mode off, or the goal already has a lock) nothing is recorded, so a mode-off goal keeps
 *   today's exact event sequence.
 * - `auto_approve`: the runner calls `autoLock` and goes straight to attempt 1. The goal never enters
 *   `awaiting_approval` and no human card is raised; if `autoLock` says no (or throws) the goal parks.
 */
export type GoalApprovalDecision =
  | { outcome: 'park'; tier?: ApprovalTier; reason?: string }
  | { outcome: 'skip'; reason?: GoalVerifierSkipReason }
  | { outcome: 'auto_approve'; via: 'creator' | 'auto_t0' };

export interface GoalVerifyInput {
  goal: Goal;
  attemptN: number;
  output: string;
  summary?: string;
  signal: AbortSignal;
}

export type GoalVerifyResult = Verdict & {
  decision: 'converged' | 'retry' | 'review';
  reviewReason?: string;
  level?: VerificationLevel;
  /** The workspace commit this result was verified at; wiring adds it for a mission goal (`verified` only). */
  verifiedSha?: string;
  /**
   * The workspace commit the checks of THIS attempt ran against, for every decision (retry, review, converged);
   * wiring sets it for a mission goal (`withMissionWorkspace`). `GoalRunner` only records it in `verify_done`
   * (`verifyDonePayload`); it is never a status field.
   */
  checkedSha?: string;
  /**
   * True when that attempt's checks ran in the sandbox on the materialized commit (wiring: `workerSandboxed`,
   * `withMissionWorkspace`). `GoalRunner` only records it in `verify_done` (`verifyDonePayload`) as `sandboxed`.
   */
  checkedSandboxed?: boolean;
};

export const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The checked sha `verify_done` recorded for attempt `attemptN` (the latest such event), else `undefined`. */
export function checkedShaOf(
  events: ReadonlyArray<{ eventType: string; payload: Record<string, unknown> }>,
  attemptN: number | undefined,
): string | undefined {
  const sha = events
    .filter((e) => e.eventType === 'verify_done' && e.payload.attemptN === attemptN)
    .at(-1)?.payload.sha;
  return typeof sha === 'string' && SHA.test(sha) ? sha : undefined;
}

/**
 * The terminal-status fields for a converged result: the level (`unverified` when the verifier gave
 * none) and, only for a `verified` level with a well-formed sha, the commit it was verified at.
 * Enforcer of "a verified sha is recorded only with the verified level" (verified-sha.test.ts).
 */
export function verifiedStamp(
  level: VerificationLevel | undefined,
  sha: string | undefined,
): { verificationLevel: VerificationLevel; verifiedSha?: string } {
  return {
    verificationLevel: level ?? 'unverified',
    ...(level === 'verified' && sha !== undefined && SHA.test(sha) ? { verifiedSha: sha } : {}),
  };
}

export interface GoalVerifierPort {
  /**
   * Decide what happens after a successful planning turn. MUST answer `skip` (no reason) for a goal
   * that already has a lock: a restart that re-enters planning must not re-park an approved goal.
   */
  needsApproval(goal: Goal): GoalApprovalDecision;
  /** The rev of the goal's latest saved draft, 0 when none: `draftChecks` compares it before and after the planning turn. */
  latestDraftRev(goalId: string): number;
  /**
   * Lock the latest draft for an `auto_approve` decision, without a human step. False when it may not
   * (the draft changed, the rules no longer allow it); the runner then parks the goal for a person.
   */
  autoLock(goal: Goal): Promise<boolean>;
  /** Verify one attempt against the lock. Called by `GoalRunner.judgeAttempt` (a later task). */
  verify(i: GoalVerifyInput): Promise<GoalVerifyResult>;
  /**
   * Called once, after approval and before attempt 1. Must be a no-op for a goal with no lock
   * (a goal rejected with "run unverified" resumes through the same path).
   */
  captureBaseline(goal: Goal): Promise<void>;
  /**
   * The descriptions of the locked checks, `[]` when the goal has no lock. Write-once, so the
   * rendered goal prompt stays static for the goal's life (static-first prompt rule).
   */
  approvedCheckDescriptions(goal: Goal): readonly string[];
}
