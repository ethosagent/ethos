import type { GoalApprovalPort } from '@ethosagent/mission-runner';
import type { Goal, GoalEvent, GoalVerificationStore } from '@ethosagent/types';

/** The two review-service calls the approver makes (`GoalReviewService.approveDraft`, a structural subset). */
export interface GoalChecksReview {
  approveDraft(input: {
    goalId: string;
    rev: number;
    draftSha256: string;
    actor: string;
    via: 'web' | 'cli' | 'channel' | 'creator';
    operator: boolean;
    acknowledgeWeak: boolean;
  }): Promise<{ tier: string }>;
}

/**
 * `createGoalChecksApprover` over a goal store INSTANCE: each method is called on the store, never
 * detached (a SQLite-backed store reads `this.db`). Pinned by `mission-goal-approval.test.ts`,
 * "calls the goal store methods bound to the store".
 */
export function createGoalChecksApproverOver(
  store: {
    get(id: string): Pick<Goal, 'status'> | null;
    latestDraft: GoalVerificationStore['latestDraft'];
    getEvents?(id: string): GoalEvent[];
  },
  review: GoalChecksReview,
): GoalApprovalPort {
  return createGoalChecksApprover({
    store: {
      get: (id) => store.get(id),
      latestDraft: (id) => store.latestDraft(id),
      ...(store.getEvents ? { getEvents: (id) => store.getEvents?.(id) ?? [] } : {}),
    },
    review,
  });
}

/**
 * `GoalApprovalPort` over the goal review service, for a YOLO mission (`MissionGoalApprover`): the
 * latest draft of a goal parked in `awaiting_approval` is approved as `mission:auto`, `operator`
 * true (so a T2 draft is not refused for want of one) and `acknowledgeWeak` FALSE: a draft with no
 * strong check is refused (`weak_spec`) and stays parked for a person, because acknowledging a weak
 * spec is the one step that lets an unchecked goal through. The review service re-checks the draft
 * (`conflict` if it moved) and writes the lock, the review row and the event. A thrown service error
 * is its `code`; anything else is `approve_failed` (never a throw into the tick). Pinned by
 * `mission-goal-approval.test.ts`.
 */
export function createGoalChecksApprover(d: {
  store: {
    get(id: string): Pick<Goal, 'status'> | null;
    latestDraft: GoalVerificationStore['latestDraft'];
    getEvents?(id: string): GoalEvent[];
  };
  review: GoalChecksReview;
}): GoalApprovalPort {
  return {
    // Read-only: a goal in `needs_review` and the reason its newest `review_requested` gave. No decision
    // is made here (the owner's `ethos goals review`); pinned by mission-goal-approval.test.ts.
    reviewOf: (goalId) => {
      if (d.store.get(goalId)?.status !== 'needs_review') return null;
      const asked = (d.store.getEvents?.(goalId) ?? []).filter(
        (e) => e.eventType === 'review_requested',
      );
      const reason: unknown = asked.at(-1)?.payload.reason;
      return { reason: typeof reason === 'string' ? reason : '' };
    },
    approveParked: async (goalId) => {
      const goal = d.store.get(goalId);
      if (goal?.status !== 'awaiting_approval') return { ok: false, code: 'not_parked' };
      const draft = d.store.latestDraft(goalId);
      if (draft === null) return { ok: false, code: 'no_draft' };
      try {
        const lock = await d.review.approveDraft({
          goalId,
          rev: draft.rev,
          draftSha256: draft.draftSha256,
          actor: 'mission:auto',
          via: 'cli',
          operator: true,
          acknowledgeWeak: false,
        });
        return { ok: true, tier: lock.tier };
      } catch (err) {
        const code = err instanceof Error && 'code' in err ? String(err.code) : 'approve_failed';
        return { ok: false, code };
      }
    },
  };
}
