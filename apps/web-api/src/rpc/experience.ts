import type { RecordFeedbackRefusal } from '@ethosagent/wiring';
import { ORPCError } from '@orpc/server';
import { os } from './context';

// Experience namespace — explicit feedback on assistant messages (plan experience-flywheel A5).
// Thin: one procedure marshals input into `ExperienceService` and maps one refusal. Cookie-only:
// `experience` is absent from SCOPE_MAP (middleware/dual-auth.ts), so a bearer API key fails
// closed; pinned by rpc/__tests__/experience.test.ts.

/**
 * HTTP status and oRPC code per refusal. A `Record` over the refusal union, so a refusal wiring
 * gains and this table does not fails to typecheck instead of surfacing as a 500.
 * oRPC's `BAD_REQUEST` is HTTP 400 (not 422).
 */
const REFUSAL: Record<RecordFeedbackRefusal, { code: string; status: number }> = {
  session_not_found: { code: 'NOT_FOUND', status: 404 },
  session_unbound: { code: 'BAD_REQUEST', status: 400 },
  not_assistant_message: { code: 'BAD_REQUEST', status: 400 },
};

export const experienceRouter = {
  feedback: os.experience.feedback.handler(async ({ input, context }) => {
    const result = await context.experience.feedback(input);
    if (result.ok) return { id: result.id };
    const { code, status } = REFUSAL[result.code];
    throw new ORPCError(code, { status, message: result.reason });
  }),
};
