import type {
  EvidenceRow,
  Goal,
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
// crash between them leaves a decided goal with no `review_decided` event.

export type ReviewErrorCodeLike = 'bad_state' | 'not_found' | 'forbidden';

export interface ReviewDecisionInput {
  goalId: string;
  kind: 'accept' | 'reject' | 'retry';
  note: string;
  actor: string;
  via: 'web' | 'cli';
}

export interface ReviewDecideDeps {
  store: GoalStore & Pick<GoalVerificationStore, 'recordReview'>;
  evidence: EvidenceStore;
  runner: {
    finishReview(
      id: string,
      d: { kind: 'accept' | 'reject' | 'exhaust'; note: string },
    ): GoalStatus | null;
  };
  fail(code: ReviewErrorCodeLike, message: string): Error;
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
      if (!runner.finishReview(i.goalId, { kind: 'exhaust', note: i.note })) {
        throw d.fail('bad_state', `goal ${i.goalId} is no longer in review`);
      }
      outcome = 'exhausted';
    } else {
      outcome = 'retry_queued';
    }
  } else if (!runner.finishReview(i.goalId, { kind: i.kind, note: i.note })) {
    throw d.fail('bad_state', `goal ${i.goalId} is no longer in review`);
  }

  const attemptN = lastAttempt?.n ?? null;
  store.recordReview(i.goalId, attemptN, {
    kind: i.kind,
    note: i.note,
    decidedBy: i.actor,
    via: i.via,
  });
  store.appendEvent(i.goalId, 'review_decided', {
    kind: i.kind,
    via: i.via,
    actor: i.actor,
    outcome,
    ...(i.note ? { note: i.note } : {}),
  });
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
  const requested = store
    .getEvents(goalId)
    .filter((e) => e.eventType === 'review_requested')
    .at(-1);
  const attempts = store.getAttempts(goalId);
  const fromEvent = requested?.payload.attemptN;
  const attemptN = typeof fromEvent === 'number' ? fromEvent : (attempts.at(-1)?.n ?? 0);
  const reason = requested?.payload.reason;
  return {
    reason: typeof reason === 'string' ? reason : 'A person must decide this goal',
    attemptN,
    verdict: attempts.find((a) => a.n === attemptN)?.verdict ?? null,
    evidence: store.listEvidence(goalId, { attemptN }),
  };
}
