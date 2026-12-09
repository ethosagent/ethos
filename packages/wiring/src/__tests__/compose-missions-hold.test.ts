// The mission tick parks the live goals of a mission that cannot act and resumes the ones it parked
// (`holdPass`, compose-missions-hold.ts). The goal runner owns the mechanism (goal-runner __tests__/hold.test.ts).
import type { Goal, GoalStatus } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { build, ENABLED, savedActive, setConstitution } from './compose-missions-fixtures';

const goal = (over: Partial<Goal>): Goal => ({ id: 'g1', origin: 'mission:m1', ...over }) as Goal;

function rig(goals: Goal[]) {
  const calls: string[] = [];
  const rt = build({
    goalStore: {
      create: (i) => ({ id: `goal-${i.title}` }),
      get: () => null,
      list: (o) => goals.filter((g) => o?.status === undefined || g.status === o.status),
      getEvents: () => [],
      listReviews: () => [],
      getAttempts: () => [],
      getLock: () => null,
    },
    goalHold: {
      hold: (id, reason) => {
        calls.push(`hold:${id}:${reason}`);
        const g = goals.find((x) => x.id === id);
        if (g)
          Object.assign(g, { status: 'interrupted' as GoalStatus, errorText: `Held: ${reason}` });
        return true;
      },
      resume: async (id) => {
        calls.push(`resume:${id}`);
        const g = goals.find((x) => x.id === id);
        if (g) Object.assign(g, { status: 'running' as GoalStatus, errorText: null });
        return true;
      },
    },
  });
  return { rt, calls, goals };
}

const pause = (rt: ReturnType<typeof build>) =>
  rt.transition(
    'm1',
    {
      state: 'paused',
      pausedReason: { code: 'owner_paused', message: 'paused from the terminal' },
    },
    'cli',
  );

describe('mission tick - goal hold', () => {
  it('pausing a mission holds its running goal; resuming the mission resumes the held goal', async () => {
    setConstitution(ENABLED);
    const { rt, calls, goals } = rig([goal({ status: 'running' })]);
    await savedActive(rt, 'm1');

    await rt.tick();
    expect(calls).toEqual([]);

    await pause(rt);
    await rt.tick();
    expect(calls).toEqual(['hold:g1:its mission is paused']);
    expect(goals[0]?.status).toBe('interrupted');

    // Still paused: a held goal stays held, and a second tick holds nothing more.
    await rt.tick();
    expect(calls).toHaveLength(1);

    await rt.transition('m1', { state: 'active' }, 'cli');
    await rt.tick();
    expect(calls).toEqual(['hold:g1:its mission is paused', 'resume:g1']);
    expect(goals[0]?.status).toBe('running');
  });

  it('leaves a goal alone that is not a mission goal or was interrupted for another reason', async () => {
    setConstitution(ENABLED);
    const { rt, calls } = rig([
      goal({ id: 'chat', origin: 'cli', status: 'running' }),
      goal({ id: 'crash', status: 'interrupted', errorText: 'Interrupted: the runtime shut down' }),
    ]);
    await savedActive(rt, 'm1');
    await pause(rt);
    await rt.tick();
    await rt.transition('m1', { state: 'active' }, 'cli');
    await rt.tick();
    expect(calls).toEqual([]);
  });
});
