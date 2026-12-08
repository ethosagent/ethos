// G-MSN-VERIFY: `verify_done.sandboxed` for a mission goal is `MissionWorkspaces.sandboxed`, which is
// `live.has(goal) && containedGoal(goal)`. `containedGoal` must ask the SAME question the goal's own
// turns ask (`containedInSandbox` over the goal's workspace key `goal:<id>`, kind `goals`). It used to
// pass the bare `goal:<id>` as a session key, which `deriveWorkspaceKey` reads as `session:goal:<id>`
// (kind `chat`): with `workloads: goals, jobs` every verify reported `sandboxed: false`, so YOLO never
// landed; with `chat` listed and `goals` not, it reported true for a goal whose exec was NOT contained.

import type { ExecutionPosture, Goal, HookRegistry } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { MissionActRuntime, MissionContained } from '../compose-missions-act';
import { createMissionActBinding } from '../mission-act-binding';
import { createMissionWorkspaces } from '../mission-verified-sha';
import { containedInSandbox } from '../sandbox-workload-router';

const goal = {
  id: 'g_564991b289b04efc',
  personalityId: 'engineer',
  origin: 'mission:login-demo',
} as unknown as Goal;

const sandboxPosture = { backend: 'sandbox' } as ExecutionPosture;

/** `containedFor` exactly as `composeLoopMissions` builds it. */
function containedFor(
  workloads: Parameters<typeof containedInSandbox>[1]['workloads'],
  posture: ExecutionPosture | undefined,
): MissionContained {
  const contained = containedInSandbox((id) => (id === undefined ? undefined : posture), {
    workloads,
  });
  return (personalityId, sessionKey, ctx) =>
    contained({
      personalityId,
      sessionKey,
      ...(ctx?.rootSessionKey !== undefined ? { rootSessionKey: ctx.rootSessionKey } : {}),
      ...(ctx?.jobId !== undefined ? { jobId: ctx.jobId } : {}),
      toolName: '',
    });
}

function bound(contained: MissionContained) {
  const hooks = { registerModifying: () => () => {} } as unknown as Pick<
    HookRegistry,
    'registerModifying'
  >;
  const binding = createMissionActBinding({ sandbox: { managerFor: () => null as never }, hooks });
  binding.bind({} as unknown as MissionActRuntime, undefined, contained);
  return binding;
}

describe('containedGoal: the goal workload key, not a chat session', () => {
  it('a sandbox-posture goal with `goals` in the workloads is contained', () => {
    const b = bound(containedFor(['goals', 'jobs'], sandboxPosture));
    expect(b.containedGoal(goal)).toBe(true);
  });

  it('`goals` not routed to the box: not contained, even when `chat` is', () => {
    const b = bound(containedFor(['jobs', 'chat'], sandboxPosture));
    expect(b.containedGoal(goal)).toBe(false);
  });

  it('a non-sandbox posture, or a refused sandbox, is not contained', () => {
    expect(
      bound(containedFor(['goals'], { backend: 'docker' } as ExecutionPosture)).containedGoal(goal),
    ).toBe(false);
    expect(
      bound(containedFor(['goals'], { backend: 'local' } as ExecutionPosture)).containedGoal(goal),
    ).toBe(false);
    expect(
      bound(
        containedFor(['goals'], {
          backend: 'sandbox',
          sandboxRefused: { reason: 'credentials-missing', message: 'no key' },
        } as ExecutionPosture),
      ).containedGoal(goal),
    ).toBe(false);
  });

  it('before bind nothing is contained', () => {
    const hooks = { registerModifying: () => () => {} } as unknown as Pick<
      HookRegistry,
      'registerModifying'
    >;
    const b = createMissionActBinding({ sandbox: { managerFor: () => null as never }, hooks });
    expect(b.containedGoal(goal)).toBe(false);
  });
});

describe('MissionWorkspaces.sandboxed over the real containedGoal (verify_done.sandboxed)', () => {
  const ws = (contained: MissionContained) => {
    const b = bound(contained);
    return createMissionWorkspaces({
      materialize: async () => ({ ok: true, sha: 'a'.repeat(40), dir: '/cache/verify/g' }),
      contained: (g) => b.containedGoal(g),
    });
  };

  it('true while the contained goal is materialized, false once released', async () => {
    const w = ws(containedFor(['goals', 'jobs'], sandboxPosture));
    const { token } = await w.prepare(goal);
    expect(w.sandboxed(goal)).toBe(true);
    w.release(goal.id, token);
    expect(w.sandboxed(goal)).toBe(false);
  });

  it('false for a materialized goal whose exec is not contained', async () => {
    const w = ws(containedFor(['jobs', 'chat'], sandboxPosture));
    await w.prepare(goal);
    expect(w.materialized(goal)).toBe(true);
    expect(w.sandboxed(goal)).toBe(false);
  });

  it('false for a contained goal this call did not materialize', () => {
    const w = ws(containedFor(['goals'], sandboxPosture));
    expect(w.sandboxed(goal)).toBe(false);
  });
});
