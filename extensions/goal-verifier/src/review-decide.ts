import type {
  EvidenceRow,
  Goal,
  GoalReviewRecord,
  GoalStatus,
  GoalStore,
  GoalVerificationStore,
  Verdict,
} from '@ethosagent/types';
import type { EvidenceStore } from './evidence-store';
import { ReviewServiceError } from './review-error';

// A person's decision on a goal parked in `needs_review` (accept, reject, retry): the body of
// `GoalReviewService.decideReview` and `markReviewStarted`, kept out of review-service.ts. It adds no writer of
// goal status: accept, reject and an exhausting retry go through `runner.finishReview` (GoalRunner, one
// conditional write); a retry with attempts left is only RECORDED, and the host sweep
// (`GoalRunner.resumeApproved`) starts it (P28).
//
// What this guarantees, and what enforces it (rule 12):
//   - only a goal in `needs_review` is decided ......... `decide` (`bad_state`); pinned by review-decide.test.ts
//       "decide on a goal that is not in review".
//   - a decision that lost the race records nothing ..... `decide` writes the review row, event and evidence
//       only after `finishReview` answered a status; pinned by "a decision that loses the race".
//   - a retry with no attempt left exhausts ............ `decide`; pinned by "retry beyond maxAttempts exhausts".
//   - the first view of a review is recorded once ..... `markReviewStarted`; pinned by its three tests.
//   - every surface shows the same review ............. `readReview` (web, CLI, slash); pinned by its tests.
//
// Limitation (no enforcer): the status write and the review row / event / evidence are separate writes; a
// crash between the status write and the row leaves a decided goal with no review row or `review_decided` event
// (the row and the event are one transaction, `ReviewGoalStore.recordReviewDecision`; pinned by review-decide.test.ts "m-C").

export type ReviewErrorCodeLike = 'bad_state' | 'not_found' | 'forbidden' | 'unavailable';

/** `GoalRunner.finishReview`: the new status, null when the goal was not in review, 'unsupported' when it cannot decide. */
export type ReviewFinishResult = GoalStatus | null | 'unsupported';

export interface ReviewDecisionInput {
  goalId: string;
  kind: 'accept' | 'reject' | 'retry';
  note: string;
  actor: string;
  /** `mission_yolo`: the mission's own decision while YOLO held (`createGoalChecksApprover`). */
  via: 'web' | 'cli' | 'mission_yolo';
}

export interface ReviewDecideDeps {
  store: GoalStore &
    Pick<GoalVerificationStore, 'recordReview'> & {
      /** `ReviewGoalStore.recordReviewDecision`: the review row and its `review_decided` event in one transaction. */
      recordReviewDecision(
        goalId: string,
        attemptN: number | null,
        record: GoalReviewRecord,
        payload: Record<string, unknown>,
      ): void;
      /** `ReviewGoalStore.recordRetry`: the retry's row and event in one conditional transaction. Absent: the host cannot queue a retry. */
      recordRetry?(
        goalId: string,
        attemptN: number | null,
        record: GoalReviewRecord,
        payload: Record<string, unknown>,
      ): boolean;
    };
  evidence: EvidenceStore;
  runner: {
    finishReview(
      id: string,
      d: {
        kind: 'accept' | 'reject' | 'exhaust';
        note: string;
        actor?: string;
        via?: 'web' | 'cli' | 'mission_yolo';
      },
    ): ReviewFinishResult;
  };
  fail(code: ReviewErrorCodeLike, message: string): Error;
}

/** A finish that did not apply is a refusal: lost the race (`bad_state`) or the host cannot decide (`unavailable`). */
function finished(d: ReviewDecideDeps, goalId: string, result: ReviewFinishResult): void {
  if (result === 'unsupported') {
    throw d.fail('unavailable', `this host cannot decide a review of goal ${goalId}`);
  }
  if (result === null) throw d.fail('bad_state', `goal ${goalId} is no longer in review`);
}

export async function decideReview(d: ReviewDecideDeps, i: ReviewDecisionInput): Promise<Goal> {
  const { store, runner } = d;
  const goal = store.get(i.goalId);
  if (!goal) throw d.fail('not_found', `goal ${i.goalId} not found`);
  if (goal.status !== 'needs_review') {
    throw d.fail('bad_state', `goal ${i.goalId} is ${goal.status}, not needs_review`);
  }
  const lastAttempt = store.getAttempts(i.goalId).at(-1);
  let outcome: string = i.kind;
  if (i.kind === 'retry') {
    // Attempts left: only record; the host sweep starts attempt n+1. None left: the goal ends.
    if ((lastAttempt?.n ?? 0) >= goal.maxAttempts) {
      finished(
        d,
        i.goalId,
        runner.finishReview(i.goalId, {
          kind: 'exhaust',
          note: i.note,
          actor: i.actor,
          via: i.via,
        }),
      );
      outcome = 'exhausted';
    } else {
      outcome = 'retry_queued';
    }
  } else {
    finished(
      d,
      i.goalId,
      runner.finishReview(i.goalId, { kind: i.kind, note: i.note, actor: i.actor, via: i.via }),
    );
  }

  const attemptN = lastAttempt?.n ?? null;
  const record = { kind: i.kind, note: i.note, decidedBy: i.actor, via: i.via } as const;
  const payload = {
    kind: i.kind,
    via: i.via,
    actor: i.actor,
    outcome,
    attemptN,
    ...(i.note ? { note: i.note } : {}),
  };
  if (outcome === 'retry_queued') {
    // One conditional transaction: a retry that raced an accept, or repeats a queued one, records nothing.
    if (!store.recordRetry) {
      throw d.fail('unavailable', `this host cannot queue a retry of goal ${i.goalId}`);
    }
    if (!store.recordRetry(i.goalId, attemptN, record, payload)) {
      throw d.fail(
        'bad_state',
        `goal ${i.goalId} is no longer in review, or a retry is already queued`,
      );
    }
  } else {
    store.recordReviewDecision(i.goalId, attemptN, record, payload);
  }
  await d.evidence.put({
    goalId: i.goalId,
    attemptN,
    criterionId: null,
    kind: 'human_decision',
    producer: 'human',
    mime: 'application/json',
    text: JSON.stringify({ kind: i.kind, outcome, note: i.note, decidedBy: i.actor, via: i.via }),
  });
  const after = store.get(i.goalId);
  if (!after) throw d.fail('not_found', `goal ${i.goalId} not found`);
  return after;
}

/**
 * Record that a person first looked at a review (`review_started`), once per `review_requested`. The review
 * minutes metric is `review_requested.at` to this event to the decision. A goal that is not in review, or one
 * that does not exist, records nothing.
 */
export function markReviewStarted(store: GoalStore, goalId: string, actor: string): void {
  const goal = store.get(goalId);
  if (goal?.status !== 'needs_review') return;
  const last = store
    .getEvents(goalId)
    .filter((e) => e.eventType === 'review_requested' || e.eventType === 'review_started')
    .at(-1);
  if (!last || last.eventType === 'review_started') return;
  store.appendEvent(goalId, 'review_started', { actor });
}

/** What a surface shows a person deciding a review: why, which attempt, its verdict and that attempt's evidence. */
export interface ReviewView {
  reason: string;
  attemptN: number;
  verdict: Verdict | null;
  evidence: EvidenceRow[];
  /** A retry of this attempt is recorded and waits for a host to start it: the surfaces show that, not the decision buttons. */
  pendingRetry: boolean;
}

/** The review of a goal in `needs_review` (`not_found` / `bad_state` otherwise). Reads only; records nothing. */
export function readReview(
  store: Pick<GoalStore, 'get' | 'getAttempts' | 'getEvents'> &
    Pick<GoalVerificationStore, 'listEvidence'>,
  goalId: string,
): ReviewView {
  const goal = store.get(goalId);
  if (!goal) throw new ReviewServiceError('not_found', `goal ${goalId} not found`);
  if (goal.status !== 'needs_review') {
    throw new ReviewServiceError('bad_state', `goal ${goalId} is ${goal.status}, not needs_review`);
  }
  const events = store.getEvents(goalId);
  const requested = events.filter((e) => e.eventType === 'review_requested').at(-1);
  // Same rule as `pendingRetry` (goal-runner review-decision.ts, which the sweep starts it by): the last request or
  // decision is a retry recorded for the latest attempt.
  const last = events
    .filter((e) => e.eventType === 'review_requested' || e.eventType === 'review_decided')
    .at(-1);
  const attempts = store.getAttempts(goalId);
  const fromEvent = requested?.payload.attemptN;
  const attemptN = typeof fromEvent === 'number' ? fromEvent : (attempts.at(-1)?.n ?? 0);
  const reason = requested?.payload.reason;
  return {
    pendingRetry:
      last?.eventType === 'review_decided' &&
      last.payload.kind === 'retry' &&
      last.payload.attemptN === (attempts.at(-1)?.n ?? null),
    reason: typeof reason === 'string' ? reason : 'A person must decide this goal',
    attemptN,
    verdict: attempts.find((a) => a.n === attemptN)?.verdict ?? null,
    evidence: store.listEvidence(goalId, { attemptN }),
  };
}
