import type { GoalApprovalPort, GoalReviewFacts } from '@ethosagent/mission-runner';
import type {
  Goal,
  GoalAttempt,
  GoalCheckLock,
  GoalEvent,
  GoalVerificationStore,
} from '@ethosagent/types';
import { reviewFactsOf, thresholdOf } from './mission-review-facts';

/** The review-service calls the approver makes (`GoalReviewService`, a structural subset). */
export interface GoalChecksReview {
  approveDraft(input: {
    goalId: string;
    rev: number;
    draftSha256: string;
    actor: string;
    via: 'web' | 'cli' | 'channel' | 'creator';
    operator: boolean;
    acknowledgeWeak: boolean;
    /** The review row's and event's `via` when it differs from the lock's (`mission_yolo` for a YOLO lock). */
    rowVia?: 'mission_yolo';
  }): Promise<{ tier: string }>;
  /** A rejection of the drafted checks; absent, a YOLO mission leaves a draft it cannot lock parked. */
  rejectDraft?(input: {
    goalId: string;
    reason: string;
    runUnverified: boolean;
    actor: string;
    via: 'web' | 'cli' | 'channel' | 'mission_yolo';
  }): Promise<unknown>;
  /** A person's accept, reject or retry of a `needs_review` goal; absent, a YOLO mission does not decide reviews. */
  decideReview?(input: {
    goalId: string;
    kind: 'accept' | 'reject' | 'retry';
    note: string;
    actor: string;
    via: 'web' | 'cli' | 'mission_yolo';
  }): Promise<unknown>;
}

/** The goal store reads the approver makes. `getAttempts` and `getLock` are optional: absent, `reviewOf` gives only the reason. */
interface ApproverStore {
  get(
    id: string,
  ): (Pick<Goal, 'status'> & Partial<Pick<Goal, 'maxAttempts' | 'acceptanceCriteria'>>) | null;
  latestDraft: GoalVerificationStore['latestDraft'];
  getEvents?(id: string): GoalEvent[];
  getAttempts?(id: string): Array<Pick<GoalAttempt, 'n' | 'verdict'>>;
  getLock?(id: string): Pick<GoalCheckLock, 'payload'> | null;
}

/**
 * `createGoalChecksApprover` over a goal store INSTANCE: each method is called on the store, never
 * detached (a SQLite-backed store reads `this.db`). Pinned by `mission-goal-approval.test.ts`,
 * "calls the goal store methods bound to the store".
 */
export function createGoalChecksApproverOver(
  store: ApproverStore,
  review: GoalChecksReview,
): GoalApprovalPort {
  return createGoalChecksApprover({
    store: {
      get: (id) => store.get(id),
      latestDraft: (id) => store.latestDraft(id),
      ...(store.getEvents ? { getEvents: (id) => store.getEvents?.(id) ?? [] } : {}),
      ...(store.getAttempts ? { getAttempts: (id) => store.getAttempts?.(id) ?? [] } : {}),
      ...(store.getLock ? { getLock: (id) => store.getLock?.(id) ?? null } : {}),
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
 * (`conflict` if it moved) and writes the lock, the review row and the event (row and event `via`
 * `mission_yolo`, `rowVia`; the lock keeps `cli`). `rejectParked` rejects the draft as `mission:auto` via
 * `mission_yolo` with `runUnverified` FALSE (the goal is cancelled, never run unchecked). A thrown service error
 * is its `code`; anything else is `approve_failed` (never a throw into the tick). Pinned by
 * `mission-goal-approval.test.ts`.
 *
 * `reviewOf` is read-only. Its threshold is the one the runner judged against: the lock's
 * (`getLock`), else the goal's own spec (`acceptanceCriteria`), else 1 (`judgedSpec`,
 * extensions/goal-runner/src/retry-context.ts). `decideReview` goes through the review service
 * (`GoalReviewService.decideReview`, which writes status only through `runner.finishReview`), as
 * `mission:auto` via `mission_yolo`; a thrown error is its `code`, else `decide_failed`.
 */
export function createGoalChecksApprover(d: {
  store: {
    get: ApproverStore['get'];
    latestDraft: GoalVerificationStore['latestDraft'];
    getEvents?(id: string): GoalEvent[];
    getAttempts?: ApproverStore['getAttempts'];
    getLock?: ApproverStore['getLock'];
  };
  review: GoalChecksReview;
}): GoalApprovalPort {
  const decideReview = d.review.decideReview?.bind(d.review);
  const rejectDraft = d.review.rejectDraft?.bind(d.review);
  const codeOf = (err: unknown, fallback: string) =>
    err instanceof Error && 'code' in err ? String(err.code) : fallback;
  return {
    // Read-only: a goal in `needs_review`, the reason its newest `review_requested` gave, and what a YOLO
    // decision reads; pinned by mission-goal-approval.test.ts.
    reviewOf: (goalId): GoalReviewFacts | null => {
      const goal = d.store.get(goalId);
      if (goal?.status !== 'needs_review') return null;
      const asked = (d.store.getEvents?.(goalId) ?? []).filter(
        (e) => e.eventType === 'review_requested',
      );
      const raw: unknown = asked.at(-1)?.payload.reason;
      const facts: GoalReviewFacts = { reason: typeof raw === 'string' ? raw : '' };
      if (!d.store.getAttempts || typeof goal.maxAttempts !== 'number') return facts;
      const last = d.store.getAttempts(goalId).at(-1);
      facts.attemptsUsed = last?.n ?? 0;
      facts.maxAttempts = goal.maxAttempts;
      if (last?.verdict) {
        facts.verdict = reviewFactsOf(last.verdict, {
          threshold: thresholdOf(goal, d.store.getLock?.(goalId)),
          reason: facts.reason,
        });
      }
      // The last attempt's `verify_done.sandboxed` when it was recorded (`verifyDonePayload`, goal-runner
      // run-support.ts): `yoloReviewPolicy` skips host-verified work. Absent stays absent (no guess).
      const sandboxed: unknown = (d.store.getEvents?.(goalId) ?? [])
        .filter((e) => e.eventType === 'verify_done' && e.payload.attemptN === last?.n)
        .at(-1)?.payload.sandboxed;
      if (typeof sandboxed === 'boolean') facts.sandboxed = sandboxed;
      return facts;
    },
    ...(rejectDraft
      ? {
          rejectParked: async (goalId: string, note: string) => {
            try {
              await rejectDraft({
                goalId,
                reason: note,
                runUnverified: false,
                actor: 'mission:auto',
                via: 'mission_yolo',
              });
              return { ok: true as const };
            } catch (err) {
              return { ok: false as const, code: codeOf(err, 'reject_failed') };
            }
          },
        }
      : {}),
    ...(decideReview
      ? {
          decideReview: async (goalId, kind, note) => {
            try {
              await decideReview({
                goalId,
                kind,
                note,
                actor: 'mission:auto',
                via: 'mission_yolo',
              });
              return { ok: true as const };
            } catch (err) {
              return { ok: false as const, code: codeOf(err, 'decide_failed') };
            }
          },
        }
      : {}),
    approveParked: async (goalId) => {
      const goal = d.store.get(goalId);
      if (goal?.status !== 'awaiting_approval') return { ok: false, code: 'not_parked' };
      const draft = d.store.latestDraft(goalId);
      if (draft === null) {
        // Why: the calls the planning turn had refused, from its newest `plan_ready` (goal-runner `runPlanningPhase`).
        const plan = (d.store.getEvents?.(goalId) ?? [])
          .filter((e) => e.eventType === 'plan_ready')
          .at(-1)?.payload.refused;
        const refused = Array.isArray(plan)
          ? plan.filter((s): s is string => typeof s === 'string')
          : [];
        return { ok: false, code: 'no_draft', ...(refused.length > 0 ? { refused } : {}) };
      }
      try {
        const lock = await d.review.approveDraft({
          goalId,
          rev: draft.rev,
          draftSha256: draft.draftSha256,
          actor: 'mission:auto',
          via: 'cli',
          operator: true,
          acknowledgeWeak: false,
          rowVia: 'mission_yolo',
        });
        return { ok: true, tier: lock.tier };
      } catch (err) {
        const code = err instanceof Error && 'code' in err ? String(err.code) : 'approve_failed';
        return { ok: false, code };
      }
    },
  };
}
