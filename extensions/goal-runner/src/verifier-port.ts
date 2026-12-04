// How the goal runner reaches the verifier-first machinery without importing it.
//
// `@ethosagent/goal-verifier` sits beside this package, not below it, so the runner declares the
// port it needs structurally (the same pattern as `CheckJudge` in ./judge) and wiring binds the
// concrete verifier to it. With no port wired, or the verifier mode off, the runner behaves exactly
// as it did before verifier-first goals (pinned by __tests__/approval-park.test.ts, "no verifier").

import type { ApprovalTier, Goal, Verdict, VerificationLevel } from '@ethosagent/types';

export type GoalVerifierSkipReason = 'small' | 'creator' | 'origin' | 'mode_off';

export interface GoalApprovalDecision {
  /** True: park the goal in `awaiting_approval` after planning. */
  park: boolean;
  /**
   * Why no approval step is owed. `mode_off` records nothing (today's behaviour); every other
   * reason is written as `checks_drafted { skipped }` so the metric denominator stays clean.
   */
  skipReason?: GoalVerifierSkipReason;
  /** Risk tier of the latest draft, when one exists; carried on `goal_awaiting_human`. */
  tier?: ApprovalTier;
  /** Human-readable reason for the park; carried on `goal_awaiting_human`. */
  reason?: string;
}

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
};

export interface GoalVerifierPort {
  /**
   * Decide, after a successful planning turn, whether the goal parks for approval. MUST answer
   * `park: false` for a goal that already has a lock (a restart that re-enters planning must not
   * re-park an approved goal).
   */
  needsApproval(goal: Goal): GoalApprovalDecision;
  /** Verify one attempt against the lock. Called by `GoalRunner.judgeAttempt` (a later task). */
  verify(i: GoalVerifyInput): Promise<GoalVerifyResult>;
  /**
   * Called once, after approval and before attempt 1. Must be a no-op for a goal with no lock
   * (a goal rejected with "run unverified" resumes through the same path).
   */
  captureBaseline(goal: Goal): Promise<void>;
  /**
   * The descriptions of the locked checks, or null when the goal has no lock. Write-once, so the
   * rendered goal prompt stays static for the goal's life (static-first prompt rule).
   */
  approvedCheckDescriptions?(goal: Goal): readonly string[] | null;
}
