import { EthosError } from '@ethosagent/types';
import { ORPCError } from '@orpc/server';
import { GoalReviewApiError, type GoalReviewWebService } from '../services/goal-review.service';
import { os } from './context';

/** The review service is composed by wiring (D4); a host without one answers NOT_CONFIGURED. */
async function review<T>(
  svc: GoalReviewWebService | undefined,
  run: (s: GoalReviewWebService) => Promise<T>,
): Promise<T> {
  if (!svc) {
    throw new EthosError({
      code: 'NOT_CONFIGURED',
      cause: 'Goal check approval is not available on this server.',
      action: 'Enable goals.verifier.mode and restart the server.',
    });
  }
  try {
    return await run(svc);
  } catch (err) {
    // The one place a review refusal becomes an ORPCError; the table is `REVIEW_ERROR_HTTP`.
    if (err instanceof GoalReviewApiError) {
      throw new ORPCError(err.orpcCode, {
        status: err.status,
        message: err.message,
        data: { reason: err.reviewCode ?? null, issues: err.issues ?? [] },
      });
    }
    throw err;
  }
}

export const goalsRouter = {
  get: os.goals.get.handler(({ input, context }) => context.goals.get(input.id)),
  list: os.goals.list.handler(({ input, context }) =>
    context.goals.list({ status: input.status, limit: input.limit }),
  ),
  steer: os.goals.steer.handler(({ input, context }) =>
    context.goals.steer(input.id, input.message),
  ),
  ask: os.goals.ask.handler(({ input, context }) => context.goals.ask(input.id, input.question)),
  cancel: os.goals.cancel.handler(({ input, context }) => context.goals.cancel(input.id)),
  resume: os.goals.resume.handler(({ input, context }) => context.goals.resume(input.id)),
  create: os.goals.create.handler(({ input, context }) => context.goals.create(input)),
  settings: os.goals.settings.handler(({ context }) => context.goals.settings()),
  toolResult: os.goals.toolResult.handler(({ input, context }) =>
    context.goals.toolResult(input.goalId, input.toolCallId),
  ),
  checks: {
    get: os.goals.checks.get.handler(({ input, context }) =>
      review(context.goalReview, (s) => s.get(input.id)),
    ),
    approve: os.goals.checks.approve.handler(({ input, context }) =>
      review(context.goalReview, (s) => s.approve(input)),
    ),
    edit: os.goals.checks.edit.handler(({ input, context }) =>
      review(context.goalReview, (s) => s.edit(input)),
    ),
    reject: os.goals.checks.reject.handler(({ input, context }) =>
      review(context.goalReview, (s) => s.reject(input)),
    ),
    draft: os.goals.checks.draft.handler(({ input, context }) =>
      context.goals.draftChecks(input.id),
    ),
  },
  evidence: {
    list: os.goals.evidence.list.handler(({ input, context }) =>
      review(context.goalReview, (s) => s.evidenceList(input)),
    ),
    get: os.goals.evidence.get.handler(({ input, context }) =>
      review(context.goalReview, (s) => s.evidenceGet(input)),
    ),
    prune: os.goals.evidence.prune.handler(({ input, context }) =>
      review(context.goalReview, (s) => s.evidencePrune(input)),
    ),
  },
  reopen: os.goals.reopen.handler(({ input, context }) =>
    review(context.goalReview, (s) => s.reopen(input)),
  ),
  verifierStatus: os.goals.verifierStatus.handler(({ context }) => context.goals.verifierStatus()),
  metrics: os.goals.metrics.handler(({ input, context }) => context.goals.metrics(input.sinceDays)),
  review: {
    get: os.goals.review.get.handler(({ input, context }) =>
      review(context.goalReview, (s) => s.reviewGet(input.id)),
    ),
    decide: os.goals.review.decide.handler(({ input, context }) =>
      review(context.goalReview, (s) => s.decide(input)),
    ),
  },
};
