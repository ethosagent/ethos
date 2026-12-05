import type { GoalReviewRecord, GoalStatus, VerificationLevel } from '@ethosagent/types';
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
}
