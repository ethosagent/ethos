// The operator's opt-in upgrade of an older goal: `ethos goals checks draft <id>` and the web "Draft checks" action
// (plan 03-verifier-first-goals D13). Kept out of index.ts (size budget); `GoalRunner.draftChecks` binds the run.
//
// What this guarantees, and what enforces it (rule 12):
//   - every refusal happens before any write ........ `preflightDraft` only reads; pinned by "draftChecks refuses a locked
//       goal, a running goal and a missing goal, writing nothing" and "draftChecks overrides a small-goal skip but refuses
//       verifier_off" (draft-checks.test.ts).
//   - no retro-lock ................................. a goal with a lock is refused (`locked`) before the claim, and
//       `LeasedGoalStore.resumeForDrafting` is conditional on `interrupted` / `needs_clarification`; pinned by the same
//       tests and by goal-store resume-for-drafting.test.ts.
//   - the drafted checks always park for a person ... `GoalRunner.draftChecks` calls `parkGoal`, never `verifier.autoLock`;
//       pinned by "draftChecks never auto-locks: a strong T0 draft under autoApprove t0 still parks".
//   - an operator's request overrides the size skips only ... `small`, `creator` and `origin` skips proceed; a skip with no
//       reason (mode off, the finish-only kill switch, an unlisted personality) is `verifier_off`.
//   - no proposal, no park ........................... a planning turn that saved no draft newer than the one before it (by
//       `GoalVerifierPort.latestDraftRev`) restores the goal's prior status in ONE conditional write
//       (`LeasedGoalStore.restoreAfterDrafting`) and answers `no_checks_proposed`; pinned by "draftChecks with no new
//       proposal restores a ... goal instead of parking it" and resume-for-drafting.test.ts (restoreAfterDrafting).
//   - approval continues where the goal left off .... `nextAttemptN` (`GoalRunner.baselineThenRun`); pinned by "approval after
//       an upgrade continues at the next attempt, not attempt 1" and "... re-enters an interrupted attempt without a duplicate row".
import type { Goal, GoalAttempt } from '@ethosagent/types';
import type { LeasedGoalStore } from './config';
import type { GoalVerifierPort } from './verifier-port';

/** The static line that leads attempt n's first message when checks were approved after earlier attempts. */
export const CONTINUE_AFTER_UPGRADE =
  'Checks were approved after earlier attempts; continue the goal.';

export type DraftChecksRefusal =
  | 'not_found'
  | 'wrong_status'
  | 'locked'
  | 'verifier_off'
  | 'no_attempts_left'
  | 'unavailable'
  /** The planning turn saved no new draft (U7): the goal is back in its prior status, not parked. */
  | 'no_checks_proposed';

/** `draftChecks` answers after the planning turn: `ok` when it ran (parked, or ended some other way), else why not. */
export type DraftChecksResult = { ok: true } | { ok: false; reason: DraftChecksRefusal };

/** The attempt a goal continues at: its latest attempt when that has no verdict (interrupted), else the next one; 1 when none ran. */
export function nextAttemptN(attempts: ReadonlyArray<Pick<GoalAttempt, 'n' | 'verdict'>>): number {
  let latest: Pick<GoalAttempt, 'n' | 'verdict'> | undefined;
  for (const a of attempts) if (!latest || a.n > latest.n) latest = a;
  if (!latest) return 1;
  return latest.verdict === null ? latest.n : latest.n + 1;
}

export interface DraftPreflightDeps {
  store: Pick<
    LeasedGoalStore,
    'get' | 'getAttempts' | 'getLock' | 'resumeForDrafting' | 'restoreAfterDrafting'
  >;
  verifier: GoalVerifierPort | undefined;
  /** False while shutting down or without a loop-bearing runner or a planning turn. */
  canRun: boolean;
}

/** Read-only checks, in the order of the brief; the goal and verifier when drafting may start, else the refusal. */
export function preflightDraft(
  d: DraftPreflightDeps,
  goalId: string,
):
  | { ok: true; goal: Goal; verifier: GoalVerifierPort; attemptCount: number }
  | { ok: false; reason: DraftChecksRefusal } {
  if (!d.canRun || !d.verifier || !d.store.resumeForDrafting || !d.store.restoreAfterDrafting) {
    return { ok: false, reason: 'unavailable' };
  }
  const goal = d.store.get(goalId);
  if (!goal) return { ok: false, reason: 'not_found' };
  if (goal.status !== 'interrupted' && goal.status !== 'needs_clarification') {
    return { ok: false, reason: 'wrong_status' };
  }
  if (d.store.getLock?.(goalId)) return { ok: false, reason: 'locked' };
  const decision = d.verifier.needsApproval(goal);
  if (decision.outcome === 'skip' && !decision.reason) return { ok: false, reason: 'verifier_off' };
  const attempts = d.store.getAttempts(goalId);
  if (nextAttemptN(attempts) > goal.maxAttempts) return { ok: false, reason: 'no_attempts_left' };
  return { ok: true, goal, verifier: d.verifier, attemptCount: attempts.length };
}
