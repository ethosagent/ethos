// Task 2.5c (2.1 review S7): a session the resolver says is a mission's by tag but cannot map to a
// mission is refused `unresolved_session` by the grant gate, never passed through.
import { describe, expect, it } from 'vitest';
import { createMissionGrantGate, UnresolvedSessionError } from '../act/grant-gate';

const never = async (): Promise<never> => {
  throw new Error('guard must not run');
};

const gate = (resolve: () => string | null) =>
  createMissionGrantGate({
    sessionMission: () => resolve(),
    guard: { check: never },
    meta: {},
    contained: () => true,
    audit: { append: () => ({ id: 'e' }) as never },
  });

const payload = { sessionId: 's1', toolCallId: 'c1', toolName: 'read_file', args: {} };

describe('createMissionGrantGate with an unresolved mission session', () => {
  it('refuses unresolved_session', async () => {
    const g = gate(() => {
      throw new UnresolvedSessionError('goal g1 has origin mission:m1 but no backlog item');
    });
    expect(await g(payload)).toEqual({ error: 'out of mission grant: unresolved_session' });
  });

  it('a plain resolver failure is still gate_error', async () => {
    const g = gate(() => {
      throw new Error('db down');
    });
    expect(await g(payload)).toEqual({
      error: 'out of mission grant: gate_error (mission gate unavailable)',
    });
  });

  it('a null resolution (not a mission session) passes', async () => {
    expect(await gate(() => null)(payload)).toEqual({});
  });
});
