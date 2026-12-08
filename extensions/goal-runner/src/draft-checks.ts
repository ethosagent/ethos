// The operator's opt-in upgrade of an older goal: `ethos goals checks draft <id>` and the web "Draft checks" action
// (plan 03-verifier-first-goals D13). Kept out of index.ts (size budget); `GoalRunner.draftChecks` binds the run.
//
// What this guarantees, and what enforces it (rule 12):
//   - every refusal happens before any write ........ `preflightDraft` only reads; pinned by "draftChecks refuses a locked
//       goal, a running goal and a missing goal, writing nothing" and "draftChecks overrides a small-goal skip but refuses
//       verifier_off" (draft-checks.test.ts).
//   - no retro-lock ................................. a goal with a lock is refused (`locked`) before the claim, and
//       `LeasedGoalStore.resumeForDrafting` is conditional on `interrupted` / `needs_clarification` (and `awaiting_approval`
//       only for a goal `preflightDraft` found with no draft); pinned by the same tests and by goal-store
//       resume-for-drafting.test.ts and "draftChecks drafts for a goal parked in awaiting_approval with no draft".
//   - the drafted checks always park for a person ... `GoalRunner.draftChecks` calls `parkGoal`, never `verifier.autoLock`;
//       pinned by "draftChecks never auto-locks: a strong T0 draft under autoApprove t0 still parks".
//   - an operator's request overrides the size skips only ... `small`, `creator` and `origin` skips proceed; a skip with no
//       reason (mode off, the finish-only kill switch, an unlisted personality) is `verifier_off`.
//   - no proposal, no park ........................... a planning turn that saved no draft newer than the one before it (by
//       `GoalVerifierPort.latestDraftRev`) restores the goal's prior status in ONE conditional write
//       (`LeasedGoalStore.restoreAfterDrafting`, which also appends `checks_drafted { skipped: 'none_proposed' }` in the
//       same transaction) and settles `no_checks_proposed`; pinned by "draftChecks with no new proposal restores a ...
//       goal instead of parking it", "no proposal records checks_drafted ..." and resume-for-drafting.test.ts.
//   - the claim answers at once ....................... `GoalRunner.draftChecks` returns after preflight + claim with the
//       turn's `outcome` as a promise, so a web request is never held open for the planning turn; pinned by "draftChecks
//       answers on the claim, before the planning turn ends" and goals-draft-checks.test.ts (web-api).
//   - the run is always released ...................... `settleDrafting` releases in a `finally`; pinned by "a
//       restoreAfterDrafting|parkGoal that throws still releases the run".
//   - a refused restore is `ended`, not a proposal result ... pinned by "a restore the store refuses is outcome ended".
//   - the drafting turn replaces the goal's `planMd` (`runPlanningPhase` writes the fresh plan); a restore keeps it.
//   - approval continues where the goal left off .... `nextAttemptN` (`GoalRunner.baselineThenRun`); pinned by "approval after
//       an upgrade continues at the next attempt, not attempt 1" and "... re-enters an interrupted attempt without a duplicate row".
import type { ApprovalTier, Goal, GoalAttempt, GoalStatus } from '@ethosagent/types';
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
  | 'unavailable';

/** How the planning turn ended: parked for approval, saved no new draft (goal restored), or ended some other way
 *  (failed, cancelled, interrupted, or the restore/park was refused: read the goal's status). */
export type DraftChecksOutcome = 'parked' | 'no_checks_proposed' | 'ended';

/** What `GoalRunner.draftChecks` answers on the claim: the turn's `outcome` settles later, or why drafting did not start. */
export type DraftChecksStart =
  | { ok: true; outcome: Promise<DraftChecksOutcome> }
  | { ok: false; reason: DraftChecksRefusal };

/** The wire answer of `goals.checks.draft`: `ok` once drafting started (the outcome is read from the goal's events), else why not. */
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
  | { ok: true; goal: Goal; verifier: GoalVerifierPort; attemptCount: number; fromParked: boolean }
  | { ok: false; reason: DraftChecksRefusal } {
  if (!d.canRun || !d.verifier || !d.store.resumeForDrafting || !d.store.restoreAfterDrafting) {
    return { ok: false, reason: 'unavailable' };
  }
  const goal = d.store.get(goalId);
  if (!goal) return { ok: false, reason: 'not_found' };
  // A goal parked in awaiting_approval qualifies only with NO draft (the person has nothing to approve);
  // one with a draft is approved or rejected, never re-drafted over.
  const parkedBare = goal.status === 'awaiting_approval' && d.verifier.latestDraftRev(goalId) === 0;
  if (goal.status !== 'interrupted' && goal.status !== 'needs_clarification' && !parkedBare) {
    return { ok: false, reason: 'wrong_status' };
  }
  if (d.store.getLock?.(goalId)) return { ok: false, reason: 'locked' };
  const decision = d.verifier.needsApproval(goal);
  if (decision.outcome === 'skip' && !decision.reason) return { ok: false, reason: 'verifier_off' };
  const attempts = d.store.getAttempts(goalId);
  if (nextAttemptN(attempts) > goal.maxAttempts) return { ok: false, reason: 'no_attempts_left' };
  return {
    ok: true,
    goal,
    verifier: d.verifier,
    attemptCount: attempts.length,
    fromParked: parkedBare,
  };
}

export interface SettleDraftingDeps {
  store: Pick<LeasedGoalStore, 'get' | 'restoreAfterDrafting'>;
  verifier: GoalVerifierPort;
  goal: Goal;
  lease: string;
  attemptCount: number;
  /** The newest draft rev before the turn started. */
  revBefore: number;
  /** The planning turn; false when it ended the goal itself (failed, cancelled, interrupted). */
  plan(): Promise<boolean>;
  /** The workspace port's note of a status write that applied. */
  statusWritten(status: GoalStatus): void;
  /** Park the goal for approval (`GoalRunner.parkGoal`: one write, the park event, the hook). */
  park(fresh: Goal, info: { tier?: ApprovalTier; reason: string }): void;
  /** Forget the run's bookkeeping; idempotent. */
  release(): void;
}

/** The detached drafting run, after the claim. `release` runs in a `finally`, so a throwing store write never leaves the run registered. */
export async function settleDrafting(d: SettleDraftingDeps): Promise<DraftChecksOutcome> {
  try {
    if (!(await d.plan())) return 'ended';
    if (d.verifier.latestDraftRev(d.goal.id) <= d.revBefore) {
      if (!d.store.restoreAfterDrafting?.(d.goal.id, d.lease, d.goal.status)) return 'ended';
      d.statusWritten(d.goal.status);
      return 'no_checks_proposed';
    }
    const fresh = d.store.get(d.goal.id) ?? d.goal;
    const decision = d.verifier.needsApproval(fresh);
    d.park(fresh, {
      ...(decision.outcome === 'park' && decision.tier ? { tier: decision.tier } : {}),
      reason: `Checks drafted after ${d.attemptCount} attempt(s); the workspace was already modified. Approve them before the goal continues.`,
    });
    return d.store.get(d.goal.id)?.status === 'awaiting_approval' ? 'parked' : 'ended';
  } finally {
    d.release();
  }
}
