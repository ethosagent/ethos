// The review face of PAST goals when `goals.verifier.mode` is `off` and no verifier is composed (ruling P29):
// the evidence list, an evidence blob read and `reopen` stay available for history. Turning the verifier off
// stops NEW verification; it does not hide old verdicts, and a false-done (reopen) must stay recordable or the
// false-done rate is biased toward zero.
//
// What this guarantees, and what enforces it (rule 12):
//   - it can decide nothing about a live goal ................................ `buildLock` throws `unavailable`,
//       and `HistoryReviewService` overrides `rejectDraft` and `decideReview` to throw `unavailable` BEFORE
//       any write (a "run unverified" and a retry only RECORD a decision that a host sweep later acts on,
//       so the runner stubs below cannot stop them; they are defence in depth, and with the overrides the
//       `rejectAwaitingApproval` / `resume` / `finishReview` stubs are unreachable). Pinned by
//       __tests__/goal-history.test.ts "refuses every decision" and "refuses a retry|accept|reject
//       decision on a needs_review goal" (a real MetricsGoalStore, which has `recordRetry`).
//   - evidence bytes use the same CAS root as the full composition ............ `goals/evidence` through the
//       compose-time Storage; pinned by "reads evidence written under goals/evidence".

import type { SQLiteGoalStore } from '@ethosagent/goal-store';
import {
  type EvidenceStore,
  GoalReviewService,
  ReviewServiceError,
} from '@ethosagent/goal-verifier';
import type { Storage } from '@ethosagent/types';
import { createLockedEvidenceStore } from './goal-evidence-lock';

/** `LoopGoals.history`: what hosts read to show and reopen goals that were verified before the verifier was turned off. */
export interface GoalHistory {
  /** The goal store as the verification store (draft, lock and evidence reads). */
  verification: SQLiteGoalStore;
  /** A review service that can record a reopen and a first look, and refuses every decision. */
  review: GoalReviewService;
  evidence: EvidenceStore;
}

/** A review service for history: `rejectDraft` and `decideReview` record without needing the runner, so they refuse themselves. */
class HistoryReviewService extends GoalReviewService {
  override async decideReview(): ReturnType<GoalReviewService['decideReview']> {
    throw new ReviewServiceError(
      'unavailable',
      'goals.verifier.mode is off: reviews can no longer be decided',
    );
  }

  override async rejectDraft(): ReturnType<GoalReviewService['rejectDraft']> {
    throw new ReviewServiceError(
      'unavailable',
      'goals.verifier.mode is off: checks can no longer be rejected',
    );
  }
}

export function createGoalHistory(i: {
  dataDir: string;
  storage: Storage;
  goalStore: SQLiteGoalStore;
}): GoalHistory {
  const evidence = createLockedEvidenceStore(i);
  const review = new HistoryReviewService({
    store: i.goalStore,
    runner: {
      rejectAwaitingApproval: async () => false,
      resume: async () => false,
      steer: () => false,
      finishReview: () => null,
    },
    evidence,
    buildLock: async () => {
      throw new ReviewServiceError(
        'unavailable',
        'goals.verifier.mode is off: checks can no longer be approved',
      );
    },
    channelApprovers: () => new Set(),
    autoApprove: 'never',
  });
  return { verification: i.goalStore, review, evidence };
}
