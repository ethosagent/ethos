// `deriveWorkspaceKey` (packages/types/src/execution.ts): which cloud workspace
// a command belongs to (plan 07 D4, plan 08 Task 0.2). A goal's plan phase and
// every attempt (and the children it delegates to) share one box; a background job gets its own; an eval case
// keeps the key the eval runner chose; everything else is per root session.

import { describe, expect, it } from 'vitest';
import { deriveWorkspaceKey } from '../execution';

describe('deriveWorkspaceKey', () => {
  it('a goal attempt and the plan phase share the goal key', () => {
    expect(deriveWorkspaceKey({ sessionKey: 'goal:g1:attempt-2' })).toBe('goal:g1');
    expect(deriveWorkspaceKey({ sessionKey: 'goal:g1:plan' })).toBe('goal:g1');
  });

  it('a background job keys on its job id', () => {
    expect(deriveWorkspaceKey({ jobId: 'j9', sessionKey: 'x' })).toBe('job:j9');
  });

  it('a detached child keys on its root session', () => {
    expect(deriveWorkspaceKey({ rootSessionKey: 'r', sessionKey: 'child' })).toBe('session:r');
  });

  it('a delegated child of a goal shares the goal workspace', () => {
    expect(
      deriveWorkspaceKey({ rootSessionKey: 'goal:g1:attempt-1', sessionKey: 'child-session' }),
    ).toBe('goal:g1');
  });

  it('a delegated child of a plain chat keeps session:<root>', () => {
    expect(
      deriveWorkspaceKey({ rootSessionKey: 'telegram:123', sessionKey: 'child-session' }),
    ).toBe('session:telegram:123');
  });

  it('an ordinary turn keys on its session', () => {
    expect(deriveWorkspaceKey({ sessionKey: 'telegram:123' })).toBe('session:telegram:123');
  });

  it('a goal id containing ":" is not a goal key (goal ids are UUIDs)', () => {
    expect(deriveWorkspaceKey({ sessionKey: 'goal:a:b:attempt-1' })).toBe(
      'session:goal:a:b:attempt-1',
    );
  });

  it('an eval key is kept as the eval runner wrote it', () => {
    expect(deriveWorkspaceKey({ sessionKey: 'eval:r1:c1' })).toBe('eval:r1:c1');
  });

  it('job wins over goal only when jobId is set (a goal attempt is never a job)', () => {
    expect(deriveWorkspaceKey({ jobId: 'j1', sessionKey: 'goal:g1:attempt-1' })).toBe('job:j1');
    expect(deriveWorkspaceKey({ sessionKey: 'goal:g1:attempt-1' })).toBe('goal:g1');
  });
});
