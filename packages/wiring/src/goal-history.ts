// The review face of PAST goals when `goals.verifier.mode` is `off` and no verifier is composed (ruling P29):
// the evidence list, an evidence blob read and `reopen` stay available for history. Turning the verifier off
// stops NEW verification; it does not hide old verdicts, and a false-done (reopen) must stay recordable or the
// false-done rate is biased toward zero.
//
// What this guarantees, and what enforces it (rule 12):
//   - it can decide nothing about a live goal ................................ every runner call refuses
//       (`false` / `null`), `buildLock` throws `unavailable`, and `HistoryReviewService.rejectDraft` refuses
//       (a "run unverified" only records, so the runner stubs cannot stop it), so approve/reject/decide answer
//       a refusal and record nothing; pinned by __tests__/goal-history.test.ts "refuses every decision".
//   - evidence bytes use the same CAS root as the full composition ............ `goals/evidence` through the
//       compose-time Storage; pinned by "reads evidence written under goals/evidence".

import { join } from 'node:path';
import { FsContentStore } from '@ethosagent/cas-fs';
import type { SQLiteGoalStore } from '@ethosagent/goal-store';
import {
  type EvidenceStore,
  GoalReviewService,
  ReviewServiceError,
  terminalGoals,
} from '@ethosagent/goal-verifier';
import type { Storage } from '@ethosagent/types';
import { goalEvidenceLockPath, LockedEvidenceStore } from './goal-evidence-lock';

/** `LoopGoals.history`: what hosts read to show and reopen goals that were verified before the verifier was turned off. */
export interface GoalHistory {
  /** The goal store as the verification store (draft, lock and evidence reads). */
  verification: SQLiteGoalStore;
  /** A review service that can record a reopen and a first look, and refuses every decision. */
  review: GoalReviewService;
  evidence: EvidenceStore;
}

/** A review service for history: `rejectDraft` records a `reject_checks` row without the runner, so it refuses itself. */
class HistoryReviewService extends GoalReviewService {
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
  const evidence = new LockedEvidenceStore(
    {
      cas: new FsContentStore(join(i.dataDir, 'goals', 'evidence'), i.storage),
      rows: i.goalStore,
      allGoalIds: () => i.goalStore.list().map((g) => g.id),
      terminalGoalIds: () => terminalGoals(i.goalStore.list()).map((g) => g.id),
    },
    { path: goalEvidenceLockPath(i.dataDir) },
  );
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
