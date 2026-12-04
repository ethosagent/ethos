export { canonicalJson, sha256Hex } from './canonical';
export { buildLockPayload, LockViolationError, verifyLock } from './lock';
export type { SpecIssue } from './spec';
export {
  checkStrength,
  DEFAULT_TIMEOUT_SEC,
  MAX_CHECKS,
  MAX_RUBRIC,
  MAX_TIMEOUT_SEC,
  normalizeSpec,
  validateCheckSpec,
} from './spec';
export { classifyTier } from './tier';
