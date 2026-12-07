// Task 3.3: the circuit breaker's tick pass (packages/wiring/src/compose-missions-breaker.ts). The breaker
// itself is pinned by mission-runner `circuit-breaker*.test.ts`; here: one mission's throw, the owner channel,
// a missing notifier, building once, and that no card is sent until the caller releases the lock.

import type { MissionNotify } from '@ethosagent/mission-runner';
import type { Mission, MissionAction } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { type BreakerPassDeps, createBreakerPass } from '../compose-missions-breaker';

const NOW = new Date().toISOString();
const mission = (id: string, mode: 'standard' | 'yolo' = 'standard'): Mission =>
  ({ id, title: `Mission ${id}`, state: 'active', level: 3, mode }) as Mission;
const failedDeploy = (n: number): MissionAction =>
  ({
    id: `d${n}`,
    actionClass: 'deploy',
    state: 'failed',
    parentActionId: null,
    eventId: `e${n}`,
    createdAt: NOW,
    finishedAt: NOW,
  }) as MissionAction;

function pass(
  over: {
    ids?: string[];
    ownerChannel?: string;
    notify?: MissionNotify | undefined;
    getMissionThrowsFor?: string;
    yolo?: boolean;
  } = {},
) {
  const sends: string[] = [];
  const asks: unknown[] = [];
  const transition = vi.fn();
  const append = vi.fn();
  const warn = vi.fn();
  const deferDelivery = vi.fn((sink: Array<() => Promise<void>>) => ({
    ask: async (a: unknown) => {
      asks.push(a);
      sink.push(async () => {
        sends.push('fyi card');
      });
    },
  }));
  const built = {
    view: {
      listMissions: () =>
        (over.ids ?? ['m1']).map((id) => mission(id, over.yolo ? 'yolo' : 'standard')),
      getMission: (id: string) => {
        if (id === over.getMissionThrowsFor) throw new Error('db gone');
        return mission(id, over.yolo ? 'yolo' : 'standard');
      },
      listActions: () => [failedDeploy(1), failedDeploy(2)],
      listEvents: () => [],
    },
    machine: { transition },
    audit: { append },
    questions: { deferDelivery },
    charters: {
      load: async () => ({
        level: 3,
        delivery: { owner_channel: over.ownerChannel ?? 'slack:C1' },
      }),
    },
  };
  const notify = vi.fn(async () => {
    sends.push('report');
    return true as const;
  });
  const deps = {
    built: () => built,
    constitution: async () => ({ missions: { enabled: true, allowYolo: true } }),
    notify: () => ('notify' in over ? over.notify : (notify as MissionNotify)),
    warn,
  } as unknown as BreakerPassDeps;
  return {
    run: createBreakerPass(deps),
    notify,
    sends,
    asks,
    transition,
    append,
    warn,
    deferDelivery,
  };
}

describe('createBreakerPass', () => {
  it('one mission throws: the others still run and warn names it', async () => {
    const p = pass({ ids: ['m1', 'm2'], getMissionThrowsFor: 'm1' });
    await p.run();
    expect(p.warn).toHaveBeenCalledWith(expect.stringContaining('mission m1 breaker: db gone'));
    expect(p.transition).toHaveBeenCalledTimes(1);
    expect(p.transition).toHaveBeenCalledWith('m2', { level: 2 }, 'system', expect.anything());
  });

  it('no send happens while the lock is held: the pass queues, the returned function sends', async () => {
    const p = pass();
    const send = await p.run();
    // The caller still holds the write lock here: nothing has left the process.
    expect(p.notify).not.toHaveBeenCalled();
    expect(p.sends).toEqual([]);
    expect(p.append).toHaveBeenCalled();
    await send();
    expect(p.notify).toHaveBeenCalledWith({ platform: 'slack', chatId: 'C1' }, expect.any(String));
    expect(p.sends).toEqual(['report']);
  });

  it('a YOLO FYI card is queued, not delivered, until the returned function runs', async () => {
    const p = pass({ yolo: true });
    const send = await p.run();
    expect(p.asks).toHaveLength(1);
    expect(p.sends).toEqual([]);
    await send();
    expect(p.sends).toEqual(['fyi card']);
  });

  it('a local owner channel sends nothing', async () => {
    const p = pass({ ownerChannel: 'local' });
    const send = await p.run();
    await send();
    expect(p.notify).not.toHaveBeenCalled();
    expect(p.transition).toHaveBeenCalledTimes(1);
  });

  it('notify() returning undefined is tolerated', async () => {
    const p = pass({ notify: undefined });
    const send = await p.run();
    await expect(send()).resolves.toBeUndefined();
    expect(p.warn).not.toHaveBeenCalled();
  });

  it('a send that throws is logged, never thrown into the tick', async () => {
    const p = pass();
    p.notify.mockRejectedValueOnce(new Error('network'));
    const send = await p.run();
    await expect(send()).resolves.toBeUndefined();
    expect(p.warn).toHaveBeenCalledWith('breaker send: network');
  });

  it('builds the breaker once, not per tick', async () => {
    const p = pass({ yolo: true });
    await p.run();
    await p.run();
    expect(p.deferDelivery).toHaveBeenCalledTimes(1);
  });
});
