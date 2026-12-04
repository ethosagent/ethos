// The refusals of the goal review service; split from review-service.ts so review-decide.ts can throw them without a cycle.

export type ReviewErrorCode =
  | 'conflict'
  | 'weak_spec'
  | 'forbidden'
  | 'not_found'
  | 'bad_state'
  | 'lock_mismatch'
  | 'resume_failed'
  /** The host cannot decide a review at all (its store lacks the review transitions): a fault, not a state. */
  | 'unavailable';

/** Every refusal of this service. Surfaces map `code` to a status (web 409/403/422, CLI exit code). */
export class ReviewServiceError extends Error {
  constructor(
    readonly code: ReviewErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ReviewServiceError';
  }
}
