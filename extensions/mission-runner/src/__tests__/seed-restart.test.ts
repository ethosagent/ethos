// Live run 2026-12-09: "Implement secure server-side sessions" hit `seed_folder_diverged` (the folder held the
// unmerged work of the item before it), was requeued, and its next start asked the goal port for the SAME attempt,
// which deduped to the ended goal: the item sat `in_goal` on a failed goal forever and held the one code slot.
// A seed requeue now counts toward the port's attempt (a new goal each start), an item already linked to an ended
// goal is released, and under YOLO an item that failed on a seed block is retried once the mission merged into main
// after it. Enforcers: `seedRequeues`, `releaseEndedLinks`, `seedBlockMayHaveCleared` (act/goal-ended.ts),
// `ActBridge.run` / `#startGoals` (act/bridge.ts), `retryFailedItems` (act/retry-failed.ts).

import { afterEach, describe, expect, it } from 'vitest';
import { createOnGoalEnded, SEED_REQUEUE_CAP } from '../act/goal-ended';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

type Host = ReturnType<typeof hostSetup>;
const hosts: Host[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.store.close();
});

const SEED_ERROR =
  'Planning failed: mission_seed_failed: seed_folder_diverged: package.json, src/db.ts';

function host(mode: 'standard' | 'yolo' = 'standard') {
  let at = Date.now();
  const goals = goalPort();
  const h = hostSetup({
    briefs: briefPort([]).port,
    goals: goals.port,
    level: 2,
    mode,
    over: {
      now: () => at,
      // What a goal that never got past its seed shows: failed with the seed error, no run events.
      diagnose: {
        reads: { goal: () => ({ status: 'failed', errorText: SEED_ERROR }), events: () => [] },
        ask: async () => undefined,
      },
    },
  });
  hosts.push(h);
  // `retryFailedItems` works on the current version's items.
  h.store.insertVersion({
    missionId: 'm1',
    versionId: 'v0',
    ordinal: 0,
    title: 'v0',
    doneWhenMd: 'x',
  });
  h.store.setVersionState('m1', 'v0', 'locked');
  h.store.insertBacklogItem({
    id: 'i1',
    missionId: 'm1',
    versionId: 'v0',
    sourceKind: 'plan',
    title: 'Sessions',
    bodyMd: 'x',
    kind: 'code',
    rank: 1,
  });
  h.store.setBacklogState('i1', 'adopted');
  const later = () => {
    at += 11 * 60_000;
  };
  return { h, goals, later };
}

const run = (h: Host) => h.bridge.run(h.mission(), CHARTER);
const ended = (h: Host, goalId: string) =>
  createOnGoalEnded({ store: h.view, machine: h.machine, budget: h.budget })(
    { id: goalId, origin: 'mission:m1', costUsd: 0, errorText: SEED_ERROR },
    'failed',
    null,
  );
const item = (h: Host) => h.store.listBacklog('m1').find((i) => i.id === 'i1');

describe('a start after a seed requeue is a new goal', () => {
  it('the port is asked for the next attempt, so it never dedupes to the ended goal', async () => {
    const { h, goals, later } = host();
    const first = (await run(h)).goals[0]?.goalId ?? '';
    ended(h, first);
    expect(item(h)).toMatchObject({ state: 'adopted', goalId: null });
    later();
    const second = (await run(h)).goals[0]?.goalId ?? '';
    expect(second).not.toBe('');
    expect(second).not.toBe(first);
    expect(goals.calls.map((c) => c.attempt)).toEqual([undefined, 1]);
  });

  it('an item already linked again to its ended goal is released and starts a new one (the live state)', async () => {
    const { h, goals, later } = host();
    const first = (await run(h)).goals[0]?.goalId ?? '';
    ended(h, first);
    // What the old bridge did: the deduped start linked the ended goal again, so the item sat `in_goal` on it.
    h.store.setBacklogState('i1', 'in_goal', undefined, first);
    later();
    const ran = await run(h);
    const goal = ran.goals[0]?.goalId ?? '';
    expect(goal).not.toBe('');
    expect(goal).not.toBe(first);
    expect(item(h)).toMatchObject({ state: 'in_goal', goalId: goal });
    const relinked = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'goal')
      .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>)
      .filter((p) => p.code === 'goal_ended' && p.relinked === true);
    expect(relinked).toMatchObject([{ goal_id: first, requeued: true, error: SEED_ERROR }]);
    expect(goals.calls.at(-1)?.attempt).toBe(2);
  });
});

describe('YOLO retries an item that failed on a seed block once main moved', () => {
  /** Requeues past the cap, so the item ends `failed` on the seed block. */
  async function parked(h: Host, later: () => void) {
    for (let n = 0; n <= SEED_REQUEUE_CAP; n++) {
      ended(h, (await run(h)).goals[0]?.goalId ?? '');
      later();
    }
    expect(item(h)?.state).toBe('failed');
  }
  const merged = (h: Host) =>
    h.audit.append({
      missionId: 'm1',
      kind: 'action',
      actor: 'system',
      payload: { phase: 'done', actionId: 'a1', class: 'git_merge', target: 'git:/srv/app.git' },
    });

  it('stays failed while nothing merged, and is retried as mission:auto after a merge', async () => {
    const { h, later } = host('yolo');
    await parked(h, later);
    await run(h);
    expect(item(h)?.state).toBe('failed');
    merged(h);
    const ran = await run(h);
    expect(ran.goals.map((g) => g.itemId)).toEqual(['i1']);
    const retry = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'decision' && e.refId === 'i1')
      .at(-1);
    expect(retry?.actor).toBe('mission:auto');
    expect(JSON.parse(retry?.payloadJson ?? '{}').reason).toContain('the main branch moved');
  });

  it('standard mode leaves it for the owner', async () => {
    const { h, later } = host('standard');
    await parked(h, later);
    merged(h);
    await run(h);
    expect(item(h)?.state).toBe('failed');
  });
});
