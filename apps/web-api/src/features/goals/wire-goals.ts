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
 * `dockerAvailable`, `composed`). It builds no review service, store or sandbox. With the verifier off wiring
 * composes `history` instead (P29): the face still serves evidence and reopen for past goals, and every
 * decision is refused by that review service. Undefined when the goal store is absent, or when the backend
 * carries neither the full review fields nor `history`; `goals.checks.*` then answer NOT_CONFIGURED. `alreadyPassing` is not supplied: nothing runs the checks before
 * attempt 1 (packages/wiring/src/goal-verification.ts, limitations).
 * Pinned by __tests__/wire-goals.test.ts "reviewFace".
 */
export function reviewFace(goals: GoalsBackend | undefined): GoalReviewWebService | undefined {
  if (!goals) return undefined;
  const { store, composed, history } = goals;
  const full = goals.review && goals.verification && goals.dockerAvailable && composed;
  const review = full ? goals.review : history?.review;
  const verification = full ? goals.verification : history?.verification;
  const saveDraft = verification?.saveDraft?.bind(verification);
  if (!review || !verification || !saveDraft) return undefined;
  // History (verifier off) ran no probe and approves nothing, so it must not warn `docker_unavailable`.
  const dockerAvailable = (full && goals.dockerAvailable) || (async () => true);
  const evidence = full ? composed.evidence : history?.evidence;
  const pruneRun = evidence?.prune?.bind(evidence);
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
    ...(evidence ? { evidence } : {}),
    ...(pruneRun ? { prune: { run: pruneRun } } : {}),
    dockerAvailable,
    configuredDrivers: () => composed?.configuredDrivers() ?? new Set<string>(),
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
