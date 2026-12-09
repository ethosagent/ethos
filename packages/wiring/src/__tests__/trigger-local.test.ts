// plan missions Task 4.6, local triggers: a `watch` trigger with `after: first_deploy` exists only
// once the first deploy is done, and runs through the mission's `missionFetch`; a post-receive
// hook's `ci_failed` becomes a wake request, refused for a kind the charter does not list.

import { WakeQueue } from '@ethosagent/mission-runner';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type {
  MissionAction,
  MissionWakeEnqueueResult,
  MissionWakeRequest,
} from '@ethosagent/types';
import { WatcherManager } from '@ethosagent/watchers';
import { describe, expect, it } from 'vitest';
import { flattenTriggers } from '../compose-missions-wake';
import { createTriggerArmer, gitEventRequest } from '../mission-triggers';

const SHA = 'f'.repeat(40);

const action = (state: MissionAction['state'], cls: MissionAction['actionClass']): MissionAction =>
  ({ id: `a-${cls}-${state}`, missionId: 'm1', actionClass: cls, state }) as MissionAction;

function rig(opts: { actions?: MissionAction[]; after?: 'first_deploy' | undefined } = {}) {
  let actions = opts.actions ?? [];
  const calls: string[] = [];
  const missionFetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response('ok');
  }) as typeof fetch;
  const storage = new InMemoryStorage();
  const made: Array<{ fetchFn: typeof fetch; manager: WatcherManager }> = [];
  const enqueued: MissionWakeRequest[] = [];
  const dirs: string[] = [];
  const arm = createTriggerArmer({
    charter: async () => ({
      triggers: [
        {
          watch: {
            url: 'http://localhost:3000/api/health',
            ...(opts.after === undefined && 'after' in opts ? {} : { after: 'first_deploy' }),
          },
        },
      ],
    }),
    actions: () => actions,
    network: {
      fetchFor: () => ({ fetch: missionFetch, safeFetch: async () => ({ ok: false }) as never }),
    },
    watchersDir: (missionId) => `/w/${missionId}`,
    watchers: {
      managerFor: (_missionId, fetchFn, watchersDir) => {
        dirs.push(watchersDir);
        const manager = new WatcherManager({
          storage,
          watchersDir,
          fetchFn,
          missionWake: {
            enqueue: async (r): Promise<MissionWakeEnqueueResult> => {
              enqueued.push(r);
              return { ok: true, wakeupId: 'w1', duplicate: false };
            },
          },
        });
        made.push({ fetchFn, manager });
        return manager;
      },
    },
  });
  return {
    arm,
    made,
    dirs,
    calls,
    enqueued,
    missionFetch,
    setActions: (a: MissionAction[]) => (actions = a),
  };
}

describe('watch trigger with after: first_deploy', () => {
  it('creates no watcher until the first deploy action is done', async () => {
    const r = rig({ actions: [action('intent', 'deploy'), action('done', 'pr_open')] });
    expect(await r.arm('m1')).toEqual({ armed: [], pending: ['http://localhost:3000/api/health'] });
    expect(r.made).toEqual([]);
  });

  it('then creates one watcher with the mission-bound fetch', async () => {
    const r = rig({ actions: [action('intent', 'deploy')] });
    await r.arm('m1');
    r.setActions([action('done', 'deploy')]);
    const out = await r.arm('m1');
    expect(out.armed).toHaveLength(1);
    expect(r.made).toHaveLength(1);
    expect(r.made[0]?.fetchFn).toBe(r.missionFetch);
    const list = await r.made[0]?.manager.listWatchers();
    expect(list).toHaveLength(1);
    expect(list?.[0]?.onChange).toMatchObject({
      mission: {
        missionId: 'm1',
        trigger: { kind: 'watch', url: 'http://localhost:3000/api/health' },
      },
    });
    // The poll goes through the bound fetch, never the global one.
    const id = list?.[0]?.id ?? '';
    await r.made[0]?.manager.tick(id);
    expect(r.calls).toEqual(['http://localhost:3000/api/health']);
  });

  it('arming twice creates one watcher', async () => {
    const r = rig({ actions: [action('done', 'deploy')] });
    await r.arm('m1');
    const again = await r.arm('m1');
    expect(again.armed).toEqual([]);
    expect(await r.made[0]?.manager.listWatchers()).toHaveLength(1);
  });

  it('a watch without after is armed at once', async () => {
    const r = rig({ after: undefined });
    expect((await r.arm('m1')).armed).toHaveLength(1);
  });

  it('builds the manager on the mission own watchersDir, never a shared one', async () => {
    const r = rig({ after: undefined });
    await r.arm('m1');
    expect(r.dirs).toEqual(['/w/m1']);
  });

  it('refuses to arm when the host gives no watchersDir for the mission', async () => {
    const arm = createTriggerArmer({
      charter: async () => ({ triggers: [{ watch: { url: 'http://localhost:3000/h' } }] }),
      actions: () => [],
      network: { fetchFor: () => ({ fetch: fetch, safeFetch: async () => ({}) as never }) },
      watchersDir: () => '',
      watchers: { managerFor: () => ({}) as never },
    });
    await expect(arm('m1')).rejects.toThrow(/watchersDir/);
  });

  it('a mission with no readable charter arms nothing', async () => {
    const arm = createTriggerArmer({
      charter: async () => null,
      actions: () => [],
      network: { fetchFor: () => ({}) as never },
      watchersDir: (id) => `/w/${id}`,
      watchers: { managerFor: () => ({}) as never },
    });
    expect(await arm('gone')).toEqual({ armed: [], pending: [] });
  });
});

describe('git ci_failed from the bare repo post-receive hook', () => {
  it('builds the wake request with event_ref git:ci_failed:<sha>', () => {
    expect(gitEventRequest('m1', 'ci_failed', SHA)).toEqual({
      ok: true,
      req: {
        missionId: 'm1',
        source: 'event',
        reason: `git ci_failed ${SHA}`,
        trigger: { kind: 'git', event: 'ci_failed' },
        eventRef: `git:ci_failed:${SHA}`,
      },
    });
  });

  it('refuses an unknown kind and anything but a 40-hex sha', () => {
    expect(gitEventRequest('m1', 'deploy_failed', SHA)).toMatchObject({ code: 'bad_event_kind' });
    for (const bad of ['abc', 'g'.repeat(40), `${SHA}0`, '', `${SHA.slice(0, 39)};`])
      expect(gitEventRequest('m1', 'ci_failed', bad), bad).toMatchObject({ code: 'bad_sha' });
  });

  it('the queue refuses a kind the charter does not list, and accepts one it lists', async () => {
    const enqueue = async (listed: string[]) => {
      const queue = new WakeQueue({
        store: {
          getMission: () => ({ id: 'm1', state: 'active' }) as never,
          listEvents: () => [],
          findEventByRef: () => null,
          getReservation: () => null,
        },
        audit: { append: () => ({}) as never },
        budget: {
          reserve: async () => ({ ok: false, code: 'x', capUsd: 0, usedUsd: 0 }) as never,
          release: () => null,
        },
        triggers: async () => flattenTriggers([{ git: listed }]),
        estimateUsd: () => 1,
      });
      const g = gitEventRequest('m1', 'ci_failed', SHA);
      if (!g.ok) throw new Error('bad');
      return queue.enqueue(g.req, 'cli');
    };
    expect(await enqueue([])).toEqual({ ok: false, code: 'event_not_in_charter' });
    expect(await enqueue(['ci_failed'])).toMatchObject({ ok: true });
  });
});
