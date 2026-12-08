import type { GoalApprovalPort, GoalReviewFacts } from '@ethosagent/mission-runner';
import type {
  CriterionResult,
  Goal,
  GoalAttempt,
  GoalCheckLock,
  GoalEvent,
  GoalVerificationStore,
} from '@ethosagent/types';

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
  }): Promise<{ tier: string }>;
  /** A person's accept, reject or retry of a `needs_review` goal; absent, a YOLO mission does not decide reviews. */
  decideReview?(input: {
    goalId: string;
    kind: 'accept' | 'reject' | 'retry';
    note: string;
    actor: string;
    via: 'web' | 'cli';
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
 * How one criterion of a verdict counts toward a review decision. `fail`: a check that did not pass
 * (`pass === false`) or a criterion judged `fail`. `unverified`: judged `unverifiable` or `contested`, or
 * settled by a person (`method: 'human'`) without a pass: neither a failure nor a pass. `pass`: `pass === true`,
 * judged `pass`, or a rubric item (no `pass`, no `status`) whose score meets the threshold. Anything else
 * (a rubric item under the threshold) counts as none: the verdict's own score already weighs it.
 */
function classify(c: CriterionResult, threshold: number): 'fail' | 'unverified' | 'pass' | 'none' {
  if (c.pass === false || c.status === 'fail') return 'fail';
  if (
    c.status === 'unverifiable' ||
    c.status === 'contested' ||
    (c.method === 'human' && c.pass !== true && c.status !== 'pass')
  ) {
    return 'unverified';
  }
  if (c.pass === true || c.status === 'pass') return 'pass';
  if (c.pass === undefined && c.status === undefined && (c.score ?? 0) >= threshold) return 'pass';
  return 'none';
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
 * (`conflict` if it moved) and writes the lock, the review row and the event. A thrown service error
 * is its `code`; anything else is `approve_failed` (never a throw into the tick). Pinned by
 * `mission-goal-approval.test.ts`.
 *
 * `reviewOf` is read-only. Its threshold is the one the runner judged against: the lock's
 * (`getLock`), else the goal's own spec (`acceptanceCriteria`), else 1 (`judgedSpec`,
 * extensions/goal-runner/src/retry-context.ts). `decideReview` goes through the review service
 * (`GoalReviewService.decideReview`, which writes status only through `runner.finishReview`), as
 * `mission:auto` via `cli`; a thrown error is its `code`, else `decide_failed`.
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
        const threshold =
          d.store.getLock?.(goalId)?.payload.spec.threshold ??
          goal.acceptanceCriteria?.threshold ??
          1;
        const count = { pass: 0, fail: 0, unverified: 0, none: 0 };
        for (const c of last.verdict.perCriterion) count[classify(c, threshold)]++;
        facts.verdict = {
          score: last.verdict.score,
          threshold,
          passed: count.pass,
          failed: count.fail,
          unverified: count.unverified,
        };
      }
      return facts;
    },
    ...(decideReview
      ? {
          decideReview: async (goalId, kind, note) => {
            try {
              await decideReview({ goalId, kind, note, actor: 'mission:auto', via: 'cli' });
              return { ok: true as const };
            } catch (err) {
              const code =
                err instanceof Error && 'code' in err ? String(err.code) : 'decide_failed';
              return { ok: false as const, code };
            }
          },
        }
      : {}),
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
