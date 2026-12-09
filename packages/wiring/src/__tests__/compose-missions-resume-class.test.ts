// Task 3.3 review (B1): the owner lifts a breaker pause through `MissionsRuntime.resumeClass`
// (compose-missions-questions.ts) and every surface reads the paused classes from `missionStatusOf`.

import type { Mission, MissionEvent } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { questionMethods } from '../compose-missions-questions';
import { missionStatusOf } from '../mission-surface';

const pausedEvent: MissionEvent = {
  id: 'ev1',
  missionId: 'm1',
  traceId: 't',
  parentId: null,
  kind: 'breaker',
  actor: 'system',
  refStore: null,
  refId: null,
  payloadJson: JSON.stringify({ class: 'deploy', paused: true, count: 2 }),
  redacted: false,
  at: '2026-12-07T10:00:00.000Z',
};

function methods(events: MissionEvent[], locked = true) {
  const append = vi.fn();
  const m = questionMethods({
    guarded: (fn) => fn(),
    disposed: () => false,
    inert: async () => false,
    locked: async (fn) => (locked ? { held: true, value: await fn() } : { held: false }),
    build: () =>
      ({
        questions: {},
        act: { ledger: {} },
        view: {
          getMission: (id: string) => (id === 'm1' ? ({ id } as Mission) : null),
          listEvents: () => events,
        },
        audit: { append },
      }) as never,
    refusals: {
      disabled: { code: 'missions_disabled', message: 'off' },
      disposed: { code: 'missions_disposed', message: 'gone' },
    },
  });
  return { m, append };
}

describe('MissionsRuntime.resumeClass', () => {
  it('an owner resumes a paused class and the resume is written as that actor', async () => {
    const { m, append } = methods([pausedEvent]);
    expect(await m.resumeClass('m1', 'deploy', 'cli')).toEqual({ ok: true });
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        missionId: 'm1',
        kind: 'breaker',
        actor: 'cli',
        payload: expect.objectContaining({ class: 'deploy', paused: false }),
      }),
    );
  });

  it('refuses a non-owner, a class that is not paused, an unknown mission, and a busy lock', async () => {
    const { m, append } = methods([pausedEvent]);
    expect(await m.resumeClass('m1', 'deploy', 'mission:m1')).toEqual({
      ok: false,
      code: 'owner_required',
    });
    expect(await m.resumeClass('m1', 'pr_merge', 'web:admin')).toEqual({
      ok: false,
      code: 'not_paused',
    });
    expect(await m.resumeClass('nope', 'deploy', 'web:admin')).toEqual({
      ok: false,
      code: 'mission_not_found',
    });
    expect(append).not.toHaveBeenCalled();
    expect(await methods([pausedEvent], false).m.resumeClass('m1', 'deploy', 'cli')).toBeNull();
  });
});

describe('missionStatusOf carries the paused classes', () => {
  const m = { id: 'm1', title: 'Grow', state: 'active', level: 1, mode: 'standard' } as Mission;
  const ctx = { personalityName: 'PM', enabled: true };
  const view = (events: MissionEvent[]) => ({ listEvents: () => events, listBacklog: () => [] });

  it('lists each paused class with its label and failures, and omits the key when none is paused', () => {
    expect(missionStatusOf(m, view([pausedEvent]), ctx).pausedClasses).toEqual([
      { class: 'deploy', label: 'Deploying', failures: 2 },
    ]);
    expect('pausedClasses' in missionStatusOf(m, view([]), ctx)).toBe(false);
  });
});
