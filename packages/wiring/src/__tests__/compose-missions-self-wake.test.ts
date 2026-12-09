// Task 4.7b: `mission_schedule` bound over the wake runtime. The count check, the budget hold and
// the enqueue run under the mission write lock, so two concurrent schedules at max_pending - 1
// leave exactly max_pending wakes; the port reports the lock being busy and the queue's refusals.
import type { MissionCharterService } from '@ethosagent/mission-runner';
import { describe, expect, it } from 'vitest';
import {
  ledgerSetup,
  ROOMY,
} from '../../../../extensions/mission-runner/src/__tests__/ledger-fixtures';
import { createMissionStateMachine } from '../../../../extensions/mission-runner/src/state-machine';
import { createMissionStoreView } from '../../../../extensions/mission-runner/src/store-view';
import { createWakeRuntime, scheduleOverWake } from '../compose-missions-wake';

// The runtime's queue reads the real clock, and `at` may be at most 7 days ahead of it.
const AT = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

function rig(opts: { serialize: boolean; maxPending?: number; selfSchedule?: boolean }) {
  const s = ledgerSetup({ caps: ROOMY });
  const { machine } = createMissionStateMachine({ store: s.store, audit: s.audit });
  machine.transition('m1', { state: 'active', expectedCharterSha256: 'a'.repeat(64) }, 'web:admin');
  let tail: Promise<unknown> = Promise.resolve();
  const wake = createWakeRuntime({
    built: () => ({
      view: createMissionStoreView(s.store),
      audit: s.audit,
      charters: {
        load: async () => ({
          triggers: [],
          stop: { ends_on: '2027-12-31' },
          ...(opts.selfSchedule === false
            ? {}
            : { self_schedule: { max_pending: opts.maxPending ?? 2 } }),
        }),
      } as unknown as MissionCharterService,
      act: { budget: s.budget },
    }),
    inert: async () => false,
    guarded: (fn) => fn(),
    withLock: async (fn) => {
      if (!opts.serialize) return { held: true, value: await fn() };
      const run = tail.then(fn);
      tail = run.catch(() => undefined);
      return { held: true, value: await run };
    },
    estimateUsd: () => 1,
    signal: new AbortController().signal,
    warn: () => {},
  });
  const port = scheduleOverWake(wake.enqueue);
  const call = (reason: string) =>
    port.schedule({ missionId: 'm1', actor: 'mission:m1', at: AT, reason });
  const selfWakes = async () => (await wake.recent('m1')).filter((w) => w.source === 'self');
  return { call, selfWakes, store: s.store };
}

describe('mission_schedule binding', () => {
  it('two concurrent schedules at max_pending - 1 leave exactly max_pending pending', async () => {
    const r = rig({ serialize: true, maxPending: 2 });
    expect(await r.call('first')).toMatchObject({ ok: true });
    const both = await Promise.all([r.call('a'), r.call('b')]);
    expect(both.filter((x) => x.ok)).toHaveLength(1);
    expect(both.filter((x) => !x.ok)).toEqual([{ ok: false, code: 'max_pending' }]);
    expect(await r.selfWakes()).toHaveLength(2);
    expect(r.store.listReservations('m1')).toHaveLength(2);
  });

  it('control: without the lock the same two calls both pass the count', async () => {
    const r = rig({ serialize: false, maxPending: 2 });
    await r.call('first');
    await Promise.all([r.call('a'), r.call('b')]);
    expect(await r.selfWakes()).toHaveLength(3);
  });

  it('reports a charter without self_schedule', async () => {
    const r = rig({ serialize: true, selfSchedule: false });
    expect(await r.call('x')).toEqual({ ok: false, code: 'scheduling_not_enabled' });
  });

  it('reports a busy lock as busy', async () => {
    const port = scheduleOverWake(async () => null);
    expect(
      await port.schedule({ missionId: 'm1', actor: 'mission:m1', at: AT, reason: 'x' }),
    ).toEqual({ ok: false, code: 'busy' });
  });
});
