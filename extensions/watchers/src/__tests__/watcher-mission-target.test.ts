// plan missions Task 4.6: a watcher with `onChange.mission` enqueues a mission wake through the
// injected `MissionWakePort` and never delivers or wakes a personality.

import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { MissionWakeEnqueueResult, MissionWakeRequest } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { validateWatcherInput, type WatcherCreateInput, WatcherManager } from '../index';

const TRIGGER = { kind: 'watch' as const, url: '/watched/app.log' };

async function rig(opts: { port?: boolean; result?: MissionWakeEnqueueResult } = {}) {
  const storage = new InMemoryStorage();
  const enqueued: MissionWakeRequest[] = [];
  const woken: unknown[] = [];
  const delivered: unknown[] = [];
  const manager = new WatcherManager({
    storage,
    watchersDir: '/ethos/watchers',
    deliver: async (t, text) => {
      delivered.push([t, text]);
    },
    wake: async (e) => {
      woken.push(e);
    },
    ...(opts.port === false
      ? {}
      : {
          missionWake: {
            enqueue: async (req: MissionWakeRequest) => {
              enqueued.push(req);
              return opts.result ?? { ok: true, wakeupId: 'w1', duplicate: false };
            },
          },
        }),
  });
  await storage.mkdir('/watched');
  await storage.write('/watched/app.log', 'v1');
  const input: WatcherCreateInput = {
    id: 'w1',
    kind: 'file',
    target: '/watched/app.log',
    intervalSeconds: 60,
    onChange: { mission: { missionId: 'm1', trigger: TRIGGER } },
  };
  await manager.createWatcher(input);
  await manager.tick('w1');
  await storage.write('/watched/app.log', 'v2');
  await manager.tick('w1');
  return { manager, enqueued, woken, delivered };
}

describe('watcher mission target', () => {
  it('a change enqueues a mission wake and does not wake the personality or deliver', async () => {
    const { enqueued, woken, delivered } = await rig();
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      missionId: 'm1',
      source: 'event',
      trigger: TRIGGER,
      eventRef: expect.stringMatching(/^watcher:w1:/),
    });
    expect(enqueued[0]?.reason).toContain('w1');
    expect(woken).toEqual([]);
    expect(delivered).toEqual([]);
  });

  it('a refused enqueue costs no fire', async () => {
    const { manager } = await rig({ result: { ok: false, code: 'event_not_in_charter' } });
    expect((await manager.getWatcher('w1'))?.firesUsed ?? 0).toBe(0);
  });

  it('a fired enqueue costs one fire', async () => {
    const { manager } = await rig();
    expect((await manager.getWatcher('w1'))?.firesUsed).toBe(1);
  });

  it('with no port wired the change is dropped, not delivered to a personality', async () => {
    const { woken, delivered, enqueued } = await rig({ port: false });
    expect([woken, delivered, enqueued]).toEqual([[], [], []]);
  });

  it('a manager built without missionWake never polls a mission watcher and never uses global fetch', async () => {
    const storage = new InMemoryStorage();
    const owner = new WatcherManager({
      storage,
      watchersDir: '/ethos/watchers',
      missionWake: { enqueue: async () => ({ ok: true, wakeupId: 'w1', duplicate: false }) },
      fetchFn: async () => new Response('x'),
    });
    await owner.createWatcher({
      id: 'm-m1-abcd1234',
      kind: 'http',
      target: 'https://example.com/health',
      intervalSeconds: 60,
      onChange: { mission: { missionId: 'm1', trigger: TRIGGER } },
    });

    const globalFetch = vi.fn(async () => new Response('x'));
    vi.stubGlobal('fetch', globalFetch);
    try {
      const defaultManager = new WatcherManager({ storage, watchersDir: '/ethos/watchers' });
      expect(await defaultManager.tick('m-m1-abcd1234')).toEqual({
        changed: false,
        skipped: 'mission_wake_unwired',
      });
      expect(globalFetch).not.toHaveBeenCalled();
      // The record is skipped, not dropped: a later write by this manager keeps it.
      await defaultManager.createWatcher({
        id: 'other',
        kind: 'file',
        target: '/x',
        intervalSeconds: 60,
        onChange: { wake: { personalityId: 'ops' } },
      });
      expect(await defaultManager.getWatcher('m-m1-abcd1234')).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('validateWatcherInput accepts a mission target and refuses it beside deliver or wake', () => {
    const base = {
      id: 'w1',
      kind: 'file' as const,
      target: '/x',
      intervalSeconds: 60,
    };
    const mission = { missionId: 'm1', trigger: TRIGGER };
    expect(() => validateWatcherInput({ ...base, onChange: { mission } })).not.toThrow();
    expect(() =>
      validateWatcherInput({ ...base, onChange: { mission, wake: { personalityId: 'ops' } } }),
    ).toThrow(/mission/);
    expect(() =>
      validateWatcherInput({
        ...base,
        onChange: { mission, deliver: { platform: 'telegram', chatId: '1' } },
      }),
    ).toThrow(/mission/);
    expect(() =>
      validateWatcherInput({
        ...base,
        onChange: { mission: { missionId: ' ', trigger: TRIGGER } },
      }),
    ).toThrow(/missionId/);
  });
});
