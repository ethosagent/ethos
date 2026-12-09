import type {
  GoalCheckLock,
  GoalReviewRecord,
  GoalStatus,
  VerificationLevel,
} from '@ethosagent/types';
import { GoalAlreadyLockedError, GoalStatusChangedError } from './errors';
import { SQLiteGoalStore, statusAssignments } from './index';

// The two status writes a person's decision on a `needs_review` goal makes, kept out of index.ts (size
// budget). Each is ONE conditional UPDATE on `status = 'needs_review'`, so of two concurrent decisions (web
// and CLI, two processes) exactly one applies and the other gets false. Pinned by
// __tests__/review-store.test.ts. Not re-exported from index.ts (it extends the class defined there); import
// `@ethosagent/goal-store/review`.

type LeaveStatus = Extract<GoalStatus, 'completed' | 'failed' | 'exhausted'>;

export interface LeaveReviewExtra {
  outputMd?: string;
  outputPartial?: string;
  errorText?: string;
  verificationLevel?: VerificationLevel;
  /** Only a person's accept of a mission goal's attempt sets it (`finishReview`, goal-runner). */
  verifiedSha?: string;
}

/** A deny's audit: the review row (`recordReview`) and its `review_decided` payload. */
export interface CancelDecision {
  attemptN: number | null;
  record: GoalReviewRecord;
  payload: Record<string, unknown>;
}

export class ReviewGoalStore extends SQLiteGoalStore {
  /**
   * `needs_review` -> `completed | failed | exhausted`, the lease dropped, `completed_at` stamped. False
   * when the goal is in any other status (already decided, cancelled, or never parked).
   */
  leaveReview(goalId: string, to: LeaveStatus, extra: LeaveReviewExtra = {}): boolean {
    const { sets, values } = statusAssignments(to, { ...extra, completedAt: Date.now() });
    const result = this.db
      .prepare(
        `UPDATE goals SET ${sets.join(', ')}, lease_owner = NULL, heartbeat_at = NULL
         WHERE id = ? AND status = 'needs_review'`,
      )
      .run(...values, goalId);
    return result.changes === 1;
  }

  /** `needs_review` -> `running` under the run `owner` (a retry), lease taken. False in any other status. */
  resumeFromReview(goalId: string, owner: string): boolean {
    return this.resumeFrom(goalId, owner, ['needs_review'], false);
  }

  /**
   * Record a person's retry of the attempt `attemptN`: the review row and the `review_decided` event, in ONE
   * immediate transaction that first checks the goal is still `needs_review` and that no retry of this attempt
   * is recorded since the latest `review_requested`. False writes nothing, so a retry racing an accept, or a second retry, leaves no
   * contradictory record. Pinned by __tests__/review-store.test.ts.
   */
  recordRetry(
    goalId: string,
    attemptN: number | null,
    record: GoalReviewRecord,
    payload: Record<string, unknown>,
  ): boolean {
    return this.db
      .transaction(() => {
        const row = this.db.prepare('SELECT status FROM goals WHERE id = ?').get(goalId) as
          | { status: string }
          | undefined;
        if (row?.status !== 'needs_review') return false;
        // Only a retry since the latest `review_requested` counts: a crash that re-parks the attempt
        // opens a new request, and its retry must be recordable.
        const events = this.getEvents(goalId);
        const since = events.map((e) => e.eventType).lastIndexOf('review_requested') + 1;
        const again = events
          .slice(since)
          .some(
            (e) =>
              e.eventType === 'review_decided' &&
              e.payload.kind === 'retry' &&
              e.payload.attemptN === attemptN,
          );
        if (again) return false;
        this.recordReview(goalId, attemptN, record);
        this.appendEvent(goalId, 'review_decided', { ...payload, kind: 'retry', attemptN });
        return true;
      })
      .immediate();
  }

  /**
   * A person's decision on a goal: the review row and its `review_decided` event in ONE immediate
   * transaction, so a crash leaves both or neither (the host sweep reads the event, the history reads the row).
   * `requireStatus` is checked in the same transaction, so a cancel cannot land between a caller's check and the
   * write (throws `GoalStatusChangedError`, writes nothing). Same mechanism as `recordRetry`. Pinned by
   * __tests__/review-store.test.ts ("recordReviewDecision").
   */
  recordReviewDecision(
    goalId: string,
    attemptN: number | null,
    r: GoalReviewRecord,
    payload: Record<string, unknown>,
    opts?: { requireStatus?: GoalStatus; requireUnlocked?: boolean },
  ): void {
    this.db
      .transaction(() => {
        if (opts?.requireStatus) {
          const row = this.db.prepare('SELECT status FROM goals WHERE id = ?').get(goalId) as
            | { status: GoalStatus }
            | undefined;
          if (row?.status !== opts.requireStatus) {
            throw new GoalStatusChangedError(goalId, opts.requireStatus, row?.status ?? null);
          }
        }
        // Read inside the transaction: an approval that commits after a caller's own check is still seen.
        if (opts?.requireUnlocked && this.getLock(goalId)) throw new GoalAlreadyLockedError(goalId);
        this.recordReview(goalId, attemptN, r);
        this.appendEvent(goalId, 'review_decided', payload);
      })
      .immediate();
  }

  /**
   * A deny: the conditional cancel of a parked goal (`cancelAwaitingApproval`) and its audit
   * (`recordReviewDecision`) in ONE immediate transaction, so a cancelled goal never lacks its `reject_checks` row
   * and `review_decided` event. False (nothing written) when the goal is not `awaiting_approval`. Pinned by
   * __tests__/review-store.test.ts ("cancelWithDecision") and review-service-lock.test.ts ("m-A").
   */
  cancelWithDecision(goalId: string, d: CancelDecision): boolean {
    return this.db
      .transaction(() => {
        if (!this.cancelAwaitingApproval(goalId)) return false;
        this.recordReviewDecision(goalId, d.attemptN, d.record, d.payload);
        return true;
      })
      .immediate();
  }

  /**
   * An approval: `lockChecks` (with its `checks_locked` event) and `recordReviewDecision` in ONE immediate
   * transaction, so a lock never exists without its approval row and `review_decided` event (the nested calls
   * join this transaction). Pinned by __tests__/review-store.test.ts ("lockChecksWithDecision") and
   * review-service-lock.test.ts ("m1").
   */
  lockChecksWithDecision(
    lock: Omit<GoalCheckLock, 'approvedAt'>,
    opts: { requireStatus?: GoalStatus },
    r: GoalReviewRecord,
    payload: Record<string, unknown>,
  ): GoalCheckLock {
    return this.db
      .transaction(() => {
        const locked = this.lockChecks(lock, opts);
        this.recordReviewDecision(lock.goalId, null, r, payload);
        return locked;
      })
      .immediate();
  }
}
