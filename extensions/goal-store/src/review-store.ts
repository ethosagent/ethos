import type { GoalStatus, VerificationLevel } from '@ethosagent/types';
import { SQLiteGoalStore } from './index';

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
    const sets = ['status = ?', 'completed_at = ?', 'lease_owner = NULL', 'heartbeat_at = NULL'];
    const values: unknown[] = [to, Date.now()];
    const columns = [
      ['outputMd', 'output_md'],
      ['outputPartial', 'output_partial'],
      ['errorText', 'error_text'],
      ['verificationLevel', 'verification_level'],
    ] as const;
    for (const [key, column] of columns) {
      const value = extra[key];
      if (value !== undefined) {
        sets.push(`${column} = ?`);
        values.push(value);
      }
    }
    const result = this.db
      .prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id = ? AND status = 'needs_review'`)
      .run(...values, goalId);
    return result.changes === 1;
  }

  /** `needs_review` -> `running` under the run `owner` (a retry), lease taken. False in any other status. */
  resumeFromReview(goalId: string, owner: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE goals SET status = 'running', lease_owner = ?, heartbeat_at = ?
         WHERE id = ? AND status = 'needs_review'`,
      )
      .run(owner, Date.now(), goalId);
    return result.changes === 1;
  }
}
