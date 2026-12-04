import type { GoalCheckLock, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../canonical';
import { buildLockPayload, LockViolationError, verifyLock } from '../lock';

const spec: VerifierSpec = {
  version: 1,
  checks: [{ id: 'c1', description: 'd', kind: 'command', run: 'true', network: 'egress' }],
  rubric: [],
  threshold: 0.8,
};

function build(goalId = 'g1') {
  return buildLockPayload({
    goalId,
    goalTextSha256: 'a'.repeat(64),
    spec: structuredClone(spec), // tests mutate the payload; never share the module literal
    lockedFiles: [],
    baseline: { gitHead: null, manifestSha256: 'b'.repeat(64) },
    sandbox: { image: 'img@sha256:x', imagesByDriver: {} },
    judge: { panel: [{ alias: 'j1', family: 'anthropic' }] },
  });
}

function lockOf(goalId = 'g1'): GoalCheckLock {
  const { payload, sha256 } = build(goalId);
  return {
    goalId,
    payload,
    payloadSha256: sha256,
    approvedBy: 'mitesh',
    approvedVia: 'web',
    tier: payload.tier,
    approvedAt: 1,
  };
}

describe('buildLockPayload', () => {
  it('sets v:1, classifies the tier and hashes the canonical payload', () => {
    const { payload, sha256 } = build();
    expect(payload.v).toBe(1);
    expect(payload.tier).toBe('T1');
    expect(sha256).toBe(sha256Hex(canonicalJson(payload)));
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('verifyLock', () => {
  it('accepts an intact lock whose first event matches', () => {
    const lock = lockOf();
    expect(() => verifyLock(lock, lock.payloadSha256)).not.toThrow();
  });

  it('R2 tampered payload: mutating a payload field after hashing throws', () => {
    const lock = lockOf();
    lock.payload.goalTextSha256 = `c${'a'.repeat(63)}`;
    expect(() => verifyLock(lock, lock.payloadSha256)).toThrow(LockViolationError);
    expect(() => verifyLock(lock, lock.payloadSha256)).toThrow(/payload hash/);
  });

  it('R2 tampered spec inside the payload throws', () => {
    const lock = lockOf();
    const check = lock.payload.spec.checks[0];
    if (check?.kind === 'command') check.run = 'rm -rf /';
    expect(() => verifyLock(lock, lock.payloadSha256)).toThrow(LockViolationError);
  });

  it('R2 event mismatch: first checks_locked sha differs', () => {
    const lock = lockOf();
    expect(() => verifyLock(lock, 'f'.repeat(64))).toThrow(/first checks_locked/);
  });

  it('R2 missing event: null throws', () => {
    const lock = lockOf();
    expect(() => verifyLock(lock, null)).toThrow(/no checks_locked event/);
  });

  it('throws when payload goalId differs from the lock goalId', () => {
    const lock = { ...lockOf('g1'), goalId: 'g2' };
    expect(() => verifyLock(lock, lock.payloadSha256)).toThrow(/goalId/);
  });

  it('throws when payload tier differs from the lock tier', () => {
    const lock: GoalCheckLock = { ...lockOf(), tier: 'T0' };
    expect(() => verifyLock(lock, lock.payloadSha256)).toThrow(/tier/);
  });

  it('an intact lock passes after a JSON round-trip (the store path), NFD included', () => {
    const nfdSpec: VerifierSpec = {
      ...spec,
      rubric: [{ id: 'r1', description: 'cafe\u0301', weight: 1, evidence: ['diff'] }],
    };
    const { payload, sha256 } = buildLockPayload({ ...build().payload, spec: nfdSpec });
    const lock: GoalCheckLock = {
      goalId: 'g1',
      payload: JSON.parse(JSON.stringify(payload)),
      payloadSha256: sha256,
      approvedBy: 'mitesh',
      approvedVia: 'web',
      tier: payload.tier,
      approvedAt: 1,
    };
    expect(() => verifyLock(lock, sha256)).not.toThrow();
  });

  it('R2 flipping one char in the stringified payload JSON throws after re-parse', () => {
    const base = lockOf();
    const json = JSON.stringify(base.payload);
    const flipped = json.replace('"run":"true"', '"run":"tru3"');
    expect(flipped).not.toBe(json);
    const lock: GoalCheckLock = { ...base, payload: JSON.parse(flipped) };
    expect(() => verifyLock(lock, lock.payloadSha256)).toThrow(LockViolationError);
  });

  it('LockViolationError carries code and detail', () => {
    const err = new LockViolationError('boom');
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('lock_violation');
    expect(err.detail).toBe('boom');
  });
});
