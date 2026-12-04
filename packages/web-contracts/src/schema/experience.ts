import { z } from 'zod';

// ---------------------------------------------------------------------------
// Experience flywheel — wire shapes for the `experience` namespace (plan
// experience-flywheel A5; E2 adds metrics, playbook and unretire here).
//
// `experience.feedback` records an explicit thumbs rating on one assistant message:
//
//   POST /rpc/experience/feedback
//   {"json":{"sessionId":"s1","messageId":"m9","rating":"down","note":"wrong package manager"}}
//     -> 200 {"json":{"id":"<uuid>"}}
//   unknown session                          -> 404 NOT_FOUND
//   messageId not an assistant row of it     -> 400 BAD_REQUEST
//   bad rating, empty id, note > 500 chars   -> 400 (input validation)
//   Bearer API key                           -> 403 (cookie only: absent from SCOPE_MAP)
//
// `personalityId` is not an input: the server reads it from the session row. 'cleared' withdraws
// an earlier rating (the store keeps the latest event per message).
// ---------------------------------------------------------------------------

export const FeedbackRatingSchema = z.enum(['up', 'down', 'cleared']);
export type FeedbackRatingWire = z.infer<typeof FeedbackRatingSchema>;

export const FEEDBACK_NOTE_MAX = 500;

export const ExperienceFeedbackInputSchema = z.object({
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  rating: FeedbackRatingSchema,
  note: z.string().max(FEEDBACK_NOTE_MAX).optional(),
});
export type ExperienceFeedbackInput = z.infer<typeof ExperienceFeedbackInputSchema>;

export const ExperienceFeedbackOutputSchema = z.object({ id: z.string() });
export type ExperienceFeedbackOutput = z.infer<typeof ExperienceFeedbackOutputSchema>;
