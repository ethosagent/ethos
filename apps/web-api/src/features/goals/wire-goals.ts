// The web API's goal surfaces, built in one place (split out of index.ts for its size budget): `GoalsService`, the
// review face of the verifier-first checks, and the host's sweep that resumes approved goals (P28).
//
// What this guarantees, and what enforces it (rule 12):
//   - one resolution for "which loop owns this goal" ... `GoalsService` (`goalsFor`) and the review face
//       (`routedBy`) get the SAME `goalsFor`; pinned by __tests__/wire-goals.test.ts "reviews and resumes a team
//       goal on the team loop".
//   - this host starts approved goals ................. the sweep runs at start-up and on a timer and is stopped by
//       the returned `stop`; pinned by "sweeps approved goals at start-up and stops with the host".
//
// Limitation (no enforcer): only goals whose loop this process holds are swept; a team loop that has not been built
// yet (`TeamLoopRegistry.handleFor` builds it lazily) is built by the sweep when one of its goals is waiting.

import { ConsoleLogger } from '@ethosagent/logger';
import type { SessionStore } from '@ethosagent/types';
import { type DisposerStack, startGoalResumeSweep } from '@ethosagent/wiring';
import { GoalReviewWebService } from '../../services/goal-review.service';
import { type GoalsBackend, GoalsService } from '../../services/goals.service';

/**
 * The web face of the ONE review service wiring composed on the loop (`LoopGoals`: `review`, `verification`,
 * `dockerAvailable`, `composed`). It builds no review service, store or sandbox. Undefined when wiring composed
 * none (mode off), so `goals.checks.*` keep answering NOT_CONFIGURED. `alreadyPassing` is not supplied: nothing
 * runs the checks before attempt 1 (packages/wiring/src/goal-verification.ts, limitations).
 * Pinned by __tests__/wire-goals.test.ts "reviewFace".
 */
export function reviewFace(goals: GoalsBackend | undefined): GoalReviewWebService | undefined {
  if (!goals) return undefined;
  const { store, review, verification, dockerAvailable, composed } = goals;
  const saveDraft = verification?.saveDraft?.bind(verification);
  if (!review || !verification || !saveDraft || !dockerAvailable || !composed) return undefined;
  return new GoalReviewWebService({
    store: {
      get: (id) => store.get(id),
      getAttempts: (id) => store.getAttempts(id),
      getEvents: (id) => store.getEvents(id),
      listEvidence: (id, o) => verification.listEvidence(id, o),
      latestDraft: (id) => verification.latestDraft(id),
      getLock: (id) => verification.getLock(id),
      saveDraft,
    },
    review,
    ...(composed.evidence ? { evidence: composed.evidence } : {}),
    dockerAvailable,
    configuredDrivers: composed.configuredDrivers,
  });
}

export function wireGoals(
  opts: { goals?: GoalsBackend | undefined; sessionStore: SessionStore },
  disposers: DisposerStack,
  config: { goalCheckCommandsAllowed(): Promise<boolean> },
  /** A goal's team backend, resolved at call time (the team registry is built after this). */
  goalsFor: (personalityId: string) => Promise<GoalsBackend | undefined>,
  intervalMs?: number,
): { goalsService: GoalsService; goalReview?: GoalReviewWebService } {
  const goalsService = new GoalsService({
    sessionStore: opts.sessionStore,
    allowCheckCommands: () => config.goalCheckCommandsAllowed(),
    ...(opts.goals ? { goals: opts.goals } : {}),
    goalsFor,
  });
  if (opts.goals) {
    const stop = startGoalResumeSweep({
      sweep: () => goalsService.resumeApproved(),
      logger: new ConsoleLogger({ component: 'goals' }),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
    });
    disposers.push('goal resume sweep', stop);
  }
  const goalReview = reviewFace(opts.goals)?.routedBy(goalsFor);
  return { goalsService, ...(goalReview ? { goalReview } : {}) };
}
