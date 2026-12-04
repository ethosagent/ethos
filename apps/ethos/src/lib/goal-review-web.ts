import { GoalReviewWebService } from '@ethosagent/web-api';
import type { CreateAgentLoopResult } from '@ethosagent/wiring';

// The web face of the ONE review service wiring composed (`createGoalVerification`,
// packages/wiring/src/goal-verification.ts), handed to `createWebApi({ goalReview })`. It builds no review
// service, store or sandbox: every field below is read off `result.goals`.
//
// What this guarantees, and what enforces it (rule 12):
//   - mode off builds nothing, so `goals.checks.*` keep answering NOT_CONFIGURED ... returns undefined when
//       wiring set no `composed`; pinned by __tests__/goal-review-web.test.ts "is undefined when ...".
//   - one review service ............................................................ `review` IS wiring's;
//       pinned by "builds a GoalReviewWebService over the composed review service".
//
// Limitations (no enforcer):
//   - `alreadyPassing` is not supplied (nothing runs the checks before attempt 1).
//   - The service is bound to the MAIN loop's runner. A goal parked on a team loop
//     (`TeamLoopRegistry`) is approved through this service and resumes on the main runner, not its team's.
//   - `ethos serve` started in onboarding mode builds its web API before any loop exists; it gets no
//     `goalReview` until a restart (the setup wizard writes no `goals.verifier.*` anyway).

export function goalReviewWebFor(
  goals: CreateAgentLoopResult['goals'],
): GoalReviewWebService | undefined {
  const { composed, review, verification, dockerAvailable, store } = goals;
  if (!composed || !review || !verification || !dockerAvailable) return undefined;
  return new GoalReviewWebService({
    store: {
      get: (id) => store.get(id),
      latestDraft: (id) => verification.latestDraft(id),
      getLock: (id) => verification.getLock(id),
      saveDraft: (input) => verification.saveDraft(input),
    },
    review,
    dockerAvailable,
    configuredDrivers: composed.configuredDrivers,
  });
}
