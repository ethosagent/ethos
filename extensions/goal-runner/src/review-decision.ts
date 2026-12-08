import type { Goal, GoalStatus, GoalStore, Verdict, VerificationLevel } from '@ethosagent/types';
import type { LeasedGoalStore } from './config';
import { checkedShaOf } from './verifier-port';

// What a person's decision on a `needs_review` goal does to the goal, kept out of index.ts (size budget).
// `GoalRunner` is still the one writer of goal status: it calls these with a host that fires its hooks and
// starts its runs.
//
// What this guarantees, and what enforces it (rule 12):
//   - a decision applies at most once ... `ReviewTransitions` writes are conditional on `needs_review`
//       (`ReviewGoalStore`, extensions/goal-store review-store.ts); pinned by "a decision on a goal that is not
//       in review changes nothing".
//   - accept is stamped `human` and keeps the attempt's output; reject fails the goal with the note;
//       exhaust is never verified .... `finishReview`; pinned by review-decision.test.ts.
//   - a mission goal's accept by a PERSON (an actor not starting with `mission:`) or by the mission's YOLO
//       decision (`mission:auto` via `mission_yolo`) also stamps the commit that attempt's checks ran against
//       (`verify_done.sha`, `checkedShaOf`); any other `mission:*` accept, a non-mission goal, or no recorded
//       sha for that attempt stamps nothing ... `isPerson`, `isMissionYolo` and `finishReview`; pinned by
//       review-accept-sha.test.ts. The stamp grants nothing: `landableAt` decides.
//   - a retry is only ever recorded by surfaces, and started by the host sweep (P28) ... `pendingRetry`
//       reads the `review_decided` event; pinned by "the sweep starts a recorded retry".
//   - a recorded retry belongs to one attempt ... `pendingRetry` requires the event's `attemptN` to be the
//       latest attempt's; pinned by "a retry recorded for an earlier attempt is not started".
//
//   - a store that cannot decide is not "already decided" ... `finishReview` answers 'unsupported' (not null) when
//       the store lacks `ReviewTransitions`, so the service can report a configuration fault; pinned by
//       "a store without the review transitions answers unsupported".
//
// Limitation (no enforcer): a retry's `[REVIEWER NOTE]` is queued in memory until attempt n+1's session stores
// it; a crash in between loses it (the note stays in the review row and the `review_decided` payload).

export type ReviewDecisionKind = 'accept' | 'reject' | 'exhaust';

export interface ReviewDecisionInput {
  kind: ReviewDecisionKind;
  note: string;
  /** Who decided (`GoalReviewService.decideReview`: a web or CLI person, or `mission:*` for the mission itself). */
  actor?: string;
  /** Which surface decided; `mission_yolo` with actor `mission:auto` is the mission's own decision while YOLO held. */
  via?: 'web' | 'cli' | 'mission_yolo';
}

type LeaveStatus = Extract<GoalStatus, 'completed' | 'failed' | 'exhausted'>;

/** The two conditional writes `ReviewGoalStore` provides. */
export interface ReviewTransitions {
  leaveReview(
    goalId: string,
    to: LeaveStatus,
    extra?: {
      outputMd?: string;
      outputPartial?: string;
      errorText?: string;
      verificationLevel?: VerificationLevel;
      verifiedSha?: string;
    },
  ): boolean;
  resumeFromReview(goalId: string, owner: string): boolean;
}

export function reviewTransitions(store: GoalStore): ReviewTransitions | null {
  if (
    'leaveReview' in store &&
    typeof store.leaveReview === 'function' &&
    'resumeFromReview' in store &&
    typeof store.resumeFromReview === 'function'
  ) {
    const { leaveReview, resumeFromReview } = store;
    return {
      leaveReview: (...a) => leaveReview.apply(store, a),
      resumeFromReview: (...a) => resumeFromReview.apply(store, a),
    };
  }
  return null;
}

export interface ReviewHost {
  store: GoalStore;
  /** After the status write applied: the workspace hook and the goal_* notification for `to`. */
  left(
    goal: Goal,
    to: LeaveStatus,
    info: { output: string; errorText?: string; verdict: Verdict | null },
  ): void;
}

const DEFAULT_REJECT = 'Rejected in review';

/** A person, not the mission: an actor that starts with `mission:` (the mission's own auto-decision) is not one. */
const isPerson = (actor: string | undefined): actor is string =>
  actor !== undefined && actor !== '' && !actor.startsWith('mission:');

/**
 * The mission's own YOLO accept: actor `mission:auto` AND via `mission_yolo`. It stamps the checked commit too, but
 * the stamp grants nothing by itself: landing is decided by `landableAt` (packages/wiring mission-verified-sha.ts).
 */
const isMissionYolo = (d: ReviewDecisionInput): boolean =>
  d.actor === 'mission:auto' && d.via === 'mission_yolo';

/** The new status; null when the goal was not in review; 'unsupported' when the store cannot decide a review at all. */
export type ReviewFinish = LeaveStatus | null | 'unsupported';

/** Apply accept / reject / exhaust. */
export function finishReview(
  host: ReviewHost,
  goalId: string,
  d: ReviewDecisionInput,
): ReviewFinish {
  const { store } = host;
  const transitions = reviewTransitions(store);
  if (!transitions) return 'unsupported';
  const goal = store.get(goalId);
  if (goal?.status !== 'needs_review') return null;
  const attempts = store.getAttempts(goalId);
  const last = attempts.at(-1);
  const output = last?.outputMd ?? goal.outputPartial ?? '';
  const verdict = last?.verdict ?? null;

  if (d.kind === 'accept') {
    // A PERSON's accept (or the mission's YOLO accept) of a mission goal's attempt stamps the commit that
    // attempt's checks ran against. The stamp is not authority; the merge gate re-checks (`landableAt`).
    const sha =
      (isPerson(d.actor) || isMissionYolo(d)) && goal.origin.startsWith('mission:')
        ? checkedShaOf(store.getEvents(goalId), last?.n)
        : undefined;
    if (
      !transitions.leaveReview(goalId, 'completed', {
        outputMd: output,
        verificationLevel: 'human',
        ...(sha === undefined ? {} : { verifiedSha: sha }),
      })
    ) {
      return null;
    }
    store.appendEvent(goalId, 'done', {
      score: verdict?.score ?? null,
      attemptN: last?.n ?? 0,
      via: 'human',
    });
    host.left(goal, 'completed', { output, verdict });
    return 'completed';
  }
  if (d.kind === 'reject') {
    const errorText = d.note.trim() || DEFAULT_REJECT;
    if (!transitions.leaveReview(goalId, 'failed', { errorText, outputPartial: output }))
      return null;
    host.left(goal, 'failed', { output, errorText, verdict });
    return 'failed';
  }
  if (
    !transitions.leaveReview(goalId, 'exhausted', {
      outputPartial: output,
      verificationLevel: 'unverified',
    })
  ) {
    return null;
  }
  host.left(goal, 'exhausted', { output, verdict });
  return 'exhausted';
}

/**
 * The note of a retry a person recorded for a goal that is still in review and has not been started: the
 * LAST `review_requested` / `review_decided` event is a retry decision. Seq-ordered, so a goal that retried
 * and was parked again (a newer `review_requested`) is not retried twice. Null when there is none.
 */
export function pendingRetry(store: GoalStore, goal: Goal): { note: string } | null {
  if (goal.status !== 'needs_review') return null;
  const last = store
    .getEvents(goal.id)
    .filter((e) => e.eventType === 'review_requested' || e.eventType === 'review_decided')
    .at(-1);
  if (last?.eventType !== 'review_decided' || last.payload.kind !== 'retry') return null;
  // Bound to the attempt it was recorded for: a crash between parking a later attempt and its
  // `review_requested` must not start a retry nobody chose for THIS review.
  if (last.payload.attemptN !== (store.getAttempts(goal.id).at(-1)?.n ?? null)) return null;
  const note = last.payload.note;
  return { note: typeof note === 'string' ? note : '' };
}

/**
 * An approved lock, or a "run unverified" rejection (the only review that leaves a goal parked). The
 * rejection must answer the CURRENT park: a `review_decided { kind: 'reject_checks' }` event whose `seq` is
 * after the latest `checks_drafted { awaiting }` event. Event seq is the one monotonic order (the decision
 * and the park can be written by different processes, so wall-clock times across tables can tie or step
 * backwards); `GoalReviewService.rejectDraft` writes that event with the review row in one transaction, and only
 * `runUnverified: true` is consent (a cancel never resumes; pinned by resume-approved.test.ts "not ... run
 * unverified"). `GoalRunner.parkGoal` writes the park event with the status. A goal that re-parked
 * (interrupted before attempt 1) waits for a new decision. Pinned by resume-approved.test.ts "does not
 * resume a re-parked goal ..." (later / same millisecond / stepped-back clock) and "resumes on a decision
 * recorded in the same millisecond AFTER the park".
 */
export function decisionRecorded(store: LeasedGoalStore, goalId: string): boolean {
  if (store.getLock?.(goalId)) return true;
  const events = store.getEvents(goalId);
  const park = events
    .filter((e) => e.eventType === 'checks_drafted' && e.payload.awaiting === true)
    .at(-1);
  return events.some(
    (e) =>
      e.eventType === 'review_decided' &&
      e.payload.kind === 'reject_checks' &&
      e.payload.runUnverified === true &&
      e.seq > (park?.seq ?? 0),
  );
}
