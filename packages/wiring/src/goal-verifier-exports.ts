// The approval-side surface of `@ethosagent/goal-verifier` that apps (web-api, ethos) use. Apps reach
// extensions only through wiring (archcheck l5-apps-through-wiring), so they import these from
// `@ethosagent/wiring`; nothing here adds behaviour.
export type {
  ApproveDraftInput,
  CreatorSkipReason,
  CreatorSpecRefusal,
  EvidencePruneResult,
  ReviewErrorCode,
  ReviewView,
  VerifierMetrics,
} from '@ethosagent/goal-verifier';
export {
  approvalWarnings,
  canonicalJson,
  checkCreatorSpec,
  checkStrength,
  classifyTier,
  creatorSkipReason,
  describeCheck,
  evaluateApproval,
  GOAL_CHECKS_CARD_PREFIX,
  goalChecksCardId,
  parseGoalCardId,
  ReviewServiceError,
  readReview,
  sha256Hex,
  T2_TRIGGERS,
  validateCheckSpec,
  verifierApplies,
} from '@ethosagent/goal-verifier';
export { createGoalHistory, type GoalHistory } from './goal-history';
export { GOAL_RESUME_SWEEP_MS, startGoalResumeSweep } from './goal-resume-sweep';
export type { GoalVerification } from './goal-verification';
