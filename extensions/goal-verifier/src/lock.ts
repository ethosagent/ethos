import type { GoalCheckLock, LockPayload, VerifierSpec } from '@ethosagent/types';
import { canonicalJson, sha256Hex } from './canonical';
import { classifyTier } from './tier';

export function buildLockPayload(i: Omit<LockPayload, 'v' | 'tier'> & { spec: VerifierSpec }): {
  payload: LockPayload;
  sha256: string;
} {
  const payload: LockPayload = { ...i, v: 1, tier: classifyTier(i.spec) };
  return { payload, sha256: sha256Hex(canonicalJson(payload)) };
}

export class LockViolationError extends Error {
  readonly code = 'lock_violation';
  constructor(readonly detail: string) {
    super(`lock_violation: ${detail}`);
    this.name = 'LockViolationError';
  }
}

/**
 * Decisions D3 enforcer 3. Recomputes the payload hash and checks it against the
 * stored hash and the goal's first `checks_locked` event. Throws on any mismatch;
 * pinned by the R2 tests in __tests__/lock.test.ts.
 */
export function verifyLock(lock: GoalCheckLock, firstLockedEventSha: string | null): void {
  const actual = sha256Hex(canonicalJson(lock.payload));
  if (actual !== lock.payloadSha256) {
    throw new LockViolationError('payload hash does not match stored payloadSha256');
  }
  if (firstLockedEventSha === null) {
    throw new LockViolationError('no checks_locked event for this lock');
  }
  if (firstLockedEventSha !== lock.payloadSha256) {
    throw new LockViolationError('first checks_locked event sha256 differs from the lock');
  }
  if (lock.payload.goalId !== lock.goalId) {
    throw new LockViolationError('payload goalId differs from lock goalId');
  }
  if (lock.payload.tier !== lock.tier) {
    throw new LockViolationError('payload tier differs from lock tier');
  }
}
