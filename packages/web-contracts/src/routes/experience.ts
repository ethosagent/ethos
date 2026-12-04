import { oc } from '@orpc/contract';
import { ExperienceFeedbackInputSchema, ExperienceFeedbackOutputSchema } from '../schemas';

// Experience flywheel (plan experience-flywheel A5). Cookie-only: not in SCOPE_MAP. See
// schema/experience.ts for the request/response examples and status codes. E2 adds `metrics`,
// `playbook` and `unretire` here.

/** @experimental */
export const experience = {
  feedback: oc.input(ExperienceFeedbackInputSchema).output(ExperienceFeedbackOutputSchema),
};
