import { describe, expect, it } from 'vitest';
import {
  CHARTER_RELOAD_TEXT,
  errorReason,
  isConflictError,
  MISSIONS_OFF_TEXT,
  missionErrorText,
} from '../conflict';

// The oRPC client rethrows an `ORPCError`: an Error with `code`, `status` and `data`.
const orpc = (code: string, status: number, message: string, data?: unknown) =>
  Object.assign(new Error(message), { code, status, defined: true, data });
// Shapes as `refusal()` in `apps/web-api/src/services/missions.service.ts` throws them.
const conflict = (reason: string, message: string) =>
  orpc('CONFLICT', 409, `${reason}: ${message}`, { reason });

describe('isConflictError', () => {
  it('is true only for a charter, settings or constitution conflict reason', () => {
    expect(isConflictError(conflict('charter_conflict', 'changed'))).toBe(true);
    expect(isConflictError(conflict('settings_conflict', 'changed'))).toBe(true);
    expect(isConflictError(conflict('constitution_conflict', 'changed'))).toBe(true);
  });

  it('is false for every other 409 and for non-errors', () => {
    expect(isConflictError(conflict('missions_disabled', 'off'))).toBe(false);
    expect(isConflictError(conflict('illegal_transition', 'stopped is terminal'))).toBe(false);
    expect(isConflictError(orpc('CONFLICT', 409, 'x'))).toBe(false);
    expect(isConflictError(orpc('FORBIDDEN', 403, 'x'))).toBe(false);
    expect(isConflictError(new Error('charter_conflict: changed'))).toBe(false);
    expect(isConflictError(undefined)).toBe(false);
    expect(isConflictError('charter_conflict')).toBe(false);
  });
});

describe('missionErrorText', () => {
  it('shows the reload text for a stale page', () => {
    expect(missionErrorText(conflict('charter_conflict', 'x'), CHARTER_RELOAD_TEXT)).toBe(
      CHARTER_RELOAD_TEXT,
    );
  });

  it('says missions are off for missions_disabled', () => {
    expect(missionErrorText(conflict('missions_disabled', 'off'), CHARTER_RELOAD_TEXT)).toBe(
      MISSIONS_OFF_TEXT,
    );
  });

  it('shows the server message, without its reason prefix, for any other 409', () => {
    const err = conflict('illegal_transition', 'a stopped mission cannot start again');
    expect(errorReason(err)).toBe('illegal_transition');
    expect(missionErrorText(err, CHARTER_RELOAD_TEXT)).toBe('a stopped mission cannot start again');
  });

  it('falls back to a generic sentence', () => {
    expect(missionErrorText(undefined, CHARTER_RELOAD_TEXT)).toBe('Something went wrong.');
  });
});
