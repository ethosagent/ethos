import { describe, expect, it } from 'vitest';
import { isConflictError } from '../conflict';

describe('isConflictError', () => {
  it('reads the oRPC code and the message prefix, and nothing else', () => {
    expect(isConflictError(Object.assign(new Error('x'), { code: 'CONFLICT' }))).toBe(true);
    expect(isConflictError(new Error('charter_conflict: "m1" changed since it was read'))).toBe(
      true,
    );
    expect(isConflictError(new Error('settings_conflict: changed'))).toBe(true);
    expect(isConflictError(new Error('illegal_transition: stopped is terminal'))).toBe(false);
    expect(isConflictError(Object.assign(new Error('x'), { code: 'FORBIDDEN' }))).toBe(false);
    expect(isConflictError(undefined)).toBe(false);
    expect(isConflictError('charter_conflict')).toBe(false);
  });
});
