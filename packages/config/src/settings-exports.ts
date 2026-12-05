// Settings-block builders (`evalSuite.*`, `goals.verifier.*`) of `@ethosagent/config`, re-exported by
// the barrel (index.ts) so the barrel stays within its size ceiling.

export {
  EVAL_SUITE_DEFAULTS,
  type EvalSuiteSettings,
  resolveEvalSuite,
} from './builders/eval-suite';
export {
  buildGoalVerifierConfig,
  GOAL_VERIFIER_DEFAULTS,
  type GoalVerifierConfig,
  type GoalVerifierSettings,
  resolveGoalVerifier,
} from './builders/goal-verifier';
