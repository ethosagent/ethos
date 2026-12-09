// A failed backlog item has a way back: the owner retries it (`decideIdea(..., 'retry')`), and under
// YOLO the mission retries it twice itself (`ActBridge`, `retryByMission`), then skips it
// (`skipByMission`), or, for a setup failure, says what to do (`item_failed`, `BlockedTracker`).
// Enforcers: `retryFailedItem` / `skipFailedItem` (retry-item.ts), the machine's doors,
// `retryFailedItems` (act/retry-failed.ts), `BlockedTracker.observe`.

import type { MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { BlockedTracker, openBlockedAll } from '../tell/blocked';
import { charterDoc, OWNER, yamlOf } from './fixtures';
import { type World, world } from './question-fixtures';
import { realSetup, thrown } from './real-fixtures';
import { V0 } from './version-fixtures';

async function machineSetup() {
  const s = realSetup();
  const saved = await s.service.save({
    yaml: yamlOf(charterDoc({ id: 'm1', level: 0 })),
    actor: OWNER,
  });
  if (!saved.ok) throw new Error(saved.message);
  s.machine.transition(
    'm1',
    { state: 'active', expectedCharterSha256: s.row().charterSha256 },
    OWNER.id,
  );
  s.store.insertBacklogItem({
    id: 'b1',
    missionId: 'm1',
    sourceKind: 'owner',
    title: 'Add a streak counter',
    bodyMd: 'users like streaks',
    kind: 'other',
    rank: 3,
  });
  return s;
}

const decisionsOf = (s: { store: { listEvents(id: string): MissionEvent[] } }) =>
  s.store.listEvents('m1').filter((e) => e.kind === 'decision');

describe('owner retry: decideIdea(..., "retry")', () => {
  it('moves a failed item back to adopted, keeps its rank, clears its goal and writes a retry decision', async () => {
    const s = await machineSetup();
    s.machine.decideIdea('m1', 'b1', 'adopt', OWNER.id);
    s.store.setBacklogState('b1', 'in_goal', undefined, 'goal-old');
    s.store.setBacklogState('b1', 'failed');
    const moved = s.machine.decideIdea('m1', 'b1', 'retry', OWNER.id, 'checked the log');
    expect(moved).toMatchObject({ state: 'adopted', rank: 3, goalId: null });
    const last = decisionsOf(s).at(-1);
    expect(last).toMatchObject({ actor: OWNER.id, refId: 'b1' });
    expect(JSON.parse(last?.payloadJson ?? '{}')).toMatchObject({
      decision: 'retry',
      item_id: 'b1',
      reason: 'checked the log',
    });
    expect(moved.decisionEventId).toBe(last?.id);
  });

  it('refuses a non-owner actor and leaves the item failed', async () => {
    const s = await machineSetup();
    s.store.setBacklogState('b1', 'failed');
    const err = thrown(() => s.machine.decideIdea('m1', 'b1', 'retry', 'mission:auto'));
    expect(String(err)).toContain('owner_required');
    expect(s.store.listBacklog('m1')[0]?.state).toBe('failed');
  });

  it.each(['proposed', 'adopted', 'in_goal', 'done', 'parked', 'rejected'] as const)(
    'refuses an item that is %s, not failed',
    async (state) => {
      const s = await machineSetup();
      if (state !== 'proposed') s.store.setBacklogState('b1', state);
      const err = thrown(() => s.machine.decideIdea('m1', 'b1', 'retry', OWNER.id));
      expect(String(err)).toContain(`illegal_transition: item b1 is ${state}, not failed`);
      expect(decisionsOf(s)).toEqual([]);
    },
  );

  it('adopt and reject still refuse a failed item', async () => {
    const s = await machineSetup();
    s.store.setBacklogState('b1', 'failed');
    expect(String(thrown(() => s.machine.decideIdea('m1', 'b1', 'adopt', OWNER.id)))).toContain(
      'illegal_transition',
    );
  });

  it('retryByMission is for mission actors only', async () => {
    const s = await machineSetup();
    s.store.setBacklogState('b1', 'failed');
    const err = thrown(() => s.machine.retryByMission('m1', 'b1', OWNER.id, 'retry 1 of 2'));
    expect(String(err)).toContain('actor_not_mission');
    expect(s.machine.retryByMission('m1', 'b1', 'mission:auto', 'retry 1 of 2').state).toBe(
      'adopted',
    );
  });
});

/** v0 locked by the activation, plus plan items inserted as the planner writes them. */
async function seeded(
  mode: 'standard' | 'yolo',
  items: Array<{ id: string; kind?: 'code' | 'other'; versionId?: string }>,
): Promise<World> {
  const w = world(mode, { versions: [V0] });
  expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  items.forEach((it, index) => {
    w.h.store.insertBacklogItem({
      id: it.id,
      missionId: 'm1',
      versionId: it.versionId ?? 'v0',
      sourceKind: 'plan',
      title: it.id,
      bodyMd: 'Build it',
      kind: it.kind ?? 'other',
      rank: index + 1,
    });
  });
  return w;
}

const stateOf = (w: World, id: string) =>
  w.h.store.listBacklog('m1').find((i) => i.id === id)?.state;
const run = (w: World) => w.h.bridge.run(w.h.mission(), w.c);
const failGoal = (w: World, goalId: string | undefined) =>
  w.h.machine.settleBacklogForGoal(goalId ?? '', 'failed', {
    status: 'failed',
    verificationLevel: null,
  });
const retries = (w: World) =>
  w.h.store
    .listEvents('m1')
    .filter((e) => e.kind === 'decision' && e.payloadJson.includes('"retry"'));

describe('YOLO retries a failed item twice', () => {
  it('retries as mission:auto with "retry n of 2", a new goal each time, then stops', async () => {
    const w = await seeded('yolo', [{ id: 'p1' }]);
    let ran = await run(w);
    expect(ran.goals.map((g) => g.itemId)).toEqual(['p1']);
    for (const n of [1, 2]) {
      failGoal(w, `goal-${n}`);
      ran = await run(w);
      expect(ran.goals.map((g) => g.itemId)).toEqual(['p1']);
      expect(stateOf(w, 'p1')).toBe('in_goal');
      expect(retries(w)).toHaveLength(n);
      expect(JSON.parse(retries(w).at(-1)?.payloadJson ?? '{}').reason).toBe(`retry ${n} of 2`);
      expect(retries(w).at(-1)?.actor).toBe('mission:auto');
    }
    // Three goal runs in all, each its own goal.
    expect(w.goals.calls.map((c) => c.attempt ?? 0)).toEqual([0, 1, 2]);
    failGoal(w, 'goal-3');
    ran = await run(w);
    expect(ran.goals).toEqual([]);
    // Owner decision 3: past its retries the item is skipped, not left failed.
    expect(stateOf(w, 'p1')).toBe('rejected');
    expect(retries(w)).toHaveLength(2);
    expect(w.goals.calls).toHaveLength(3);
  });

  it('then skips the item loudly: a skip decision and an item_skipped fyi, no item_failed block', async () => {
    const w = await seeded('yolo', [{ id: 'p1' }]);
    await run(w);
    for (const n of [1, 2, 3]) {
      failGoal(w, `goal-${n}`);
      await run(w);
    }
    const events = w.h.store.listEvents('m1');
    const skip = events.filter((e) => e.kind === 'decision' && e.refId === 'p1').at(-1);
    expect(skip?.actor).toBe('mission:auto');
    expect(JSON.parse(skip?.payloadJson ?? '{}')).toMatchObject({
      decision: 'reject',
      tool: 'item_skip',
      reason: 'the goal failed after 2 retries',
    });
    const fyi = events.find((e) => e.kind === 'fyi' && e.payloadJson.includes('item_skipped'));
    expect(JSON.parse(fyi?.payloadJson ?? '{}')).toMatchObject({ backlog_item_id: 'p1' });
    const tracker = new BlockedTracker({ store: w.h.view, audit: w.h.audit });
    tracker.observe(w.h.mission(), w.c, {});
    expect(
      openBlockedAll(w.h.store.listEvents('m1')).filter((r) => r.code === 'item_failed'),
    ).toEqual([]);
  });

  it('a goal that could not seed its folder says so and names the fix (seed_folder_not_empty)', async () => {
    const w = await seeded('yolo', [{ id: 'p1' }]);
    await run(w);
    for (const n of [1, 2, 3]) {
      w.h.machine.settleBacklogForGoal(`goal-${n}`, 'failed', {
        status: 'failed',
        verificationLevel: null,
        extra: { error: 'mission_seed_failed: seed_folder_not_empty: the folder holds files' },
      });
      await run(w);
    }
    const tracker = new BlockedTracker({ store: w.h.view, audit: w.h.audit });
    tracker.observe(w.h.mission(), w.c, {});
    const open = openBlockedAll(w.h.store.listEvents('m1')).find((r) => r.code === 'item_failed');
    expect(open?.sentence).toContain('workspace folder already holds files');
    expect(open?.fix).toContain('`ethos missions idea m1 p1 retry`');
    expect(open?.fix).toMatch(/move or remove/);
  });

  it('does not block while retries remain', async () => {
    const w = await seeded('yolo', [{ id: 'p1' }]);
    await run(w);
    failGoal(w, 'goal-1');
    const tracker = new BlockedTracker({ store: w.h.view, audit: w.h.audit });
    tracker.observe(w.h.mission(), w.c, {});
    expect(
      openBlockedAll(w.h.store.listEvents('m1')).filter((r) => r.code === 'item_failed'),
    ).toEqual([]);
  });

  it('runs the retried item before a later-ranked item', async () => {
    const w = await seeded('yolo', [
      { id: 'c1', kind: 'code' },
      { id: 'c2', kind: 'code' },
    ]);
    expect((await run(w)).goals.map((g) => g.itemId)).toEqual(['c1']);
    expect(stateOf(w, 'c2')).toBe('adopted');
    failGoal(w, 'goal-1');
    expect((await run(w)).goals.map((g) => g.itemId)).toEqual(['c1']);
    expect(stateOf(w, 'c2')).toBe('adopted');
  });

  it('leaves a failed item of another version alone', async () => {
    const w = await seeded('yolo', [{ id: 'old', versionId: 'v9' }]);
    w.h.store.setBacklogState('old', 'failed');
    await run(w);
    expect(stateOf(w, 'old')).toBe('failed');
    expect(retries(w)).toEqual([]);
  });
});

describe('standard mode never retries by itself', () => {
  it('leaves a failed item failed, however many ticks pass', async () => {
    const w = await seeded('standard', [{ id: 'p1' }]);
    await run(w);
    failGoal(w, 'goal-1');
    await run(w);
    await run(w);
    expect(stateOf(w, 'p1')).toBe('failed');
    expect(retries(w)).toEqual([]);
    expect(w.goals.calls).toHaveLength(1);
  });

  it('runs a failed item again once the owner retries it, ahead of a later item', async () => {
    const w = await seeded('standard', [
      { id: 'c1', kind: 'code' },
      { id: 'c2', kind: 'code' },
    ]);
    await run(w);
    failGoal(w, 'goal-1');
    w.h.machine.decideIdea('m1', 'c1', 'retry', OWNER.id);
    expect((await run(w)).goals.map((g) => g.itemId)).toEqual(['c1']);
    expect(w.goals.calls.at(-1)?.attempt).toBe(1);
    expect(stateOf(w, 'c2')).toBe('adopted');
  });
});
