// Plan C1: the Act bridge starts a version's verify item only once every other plan item of the version is
// finished (`done`, or skipped by the mission itself: the `achieveIfDone` exemption), and its goal gets
// `maxAttempts: 1`. Enforcers: `ActBridge.#startGoals` and `othersFinished` (act/bridge.ts); the verify item's
// brief says verification only (`buildGoalBrief`, `VERIFY_ONLY`).

import { describe, expect, it } from 'vitest';
import { VERIFY_ONLY } from '../act/goal-brief';
import { type World, world } from './question-fixtures';
import { V0 } from './version-fixtures';

const VV = 'vv-v0-000000000000';

/** v0 locked, two build items (`other`, so both may run at once) and the verify item last. */
async function seeded(mode: 'standard' | 'yolo' = 'yolo'): Promise<World> {
  const w = world(mode, { versions: [V0] });
  expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  const rows: Array<[string, 'code' | 'other']> = [
    ['p1', 'other'],
    ['p2', 'other'],
    [VV, 'code'],
  ];
  rows.forEach(([id, kind], index) => {
    w.h.store.insertBacklogItem({
      id,
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: id,
      bodyMd: `Do ${id}`,
      kind,
      rank: index + 1,
    });
  });
  return w;
}

const stateOf = (w: World, id: string) =>
  w.h.store.listBacklog('m1').find((i) => i.id === id)?.state;
const started = (w: World) => w.goals.calls.map((c) => c.backlogItemId);

describe('the verify item waits for every other plan item of its version', () => {
  it('starts only after the others are done, with maxAttempts 1 and a verification-only brief', async () => {
    const w = await seeded();
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(started(w)).toEqual(['p1', 'p2']);
    expect(stateOf(w, VV)).toBe('adopted');

    // One done, one still in its goal: the verify item still waits.
    w.h.store.setBacklogState('p1', 'done');
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(started(w)).toEqual(['p1', 'p2']);

    w.h.store.setBacklogState('p2', 'done');
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(started(w)).toEqual(['p1', 'p2', VV]);
    const call = w.goals.calls.at(-1);
    expect(call?.maxAttempts).toBe(1);
    expect(call?.bodyMd).toContain(VERIFY_ONLY);
    // A build item's goal keeps the runner's default attempts.
    expect(w.goals.calls[0]?.maxAttempts).toBeUndefined();
  });

  it('a failed or parked build item keeps it waiting', async () => {
    for (const state of ['failed', 'parked'] as const) {
      const w = await seeded('standard');
      await w.h.bridge.run(w.h.mission(), w.c);
      w.h.store.setBacklogState('p1', 'done');
      w.h.store.setBacklogState('p2', state);
      await w.h.bridge.run(w.h.mission(), w.c);
      expect(started(w), state).not.toContain(VV);
    }
  });

  it('an item the mission skipped counts as finished, as achieveIfDone treats it', async () => {
    const w = await seeded();
    await w.h.bridge.run(w.h.mission(), w.c);
    w.h.store.setBacklogState('p1', 'done');
    w.h.store.setBacklogState('p2', 'failed');
    w.h.machine.skipByMission('m1', 'p2', 'nothing a retry could fix');
    expect(stateOf(w, 'p2')).toBe('rejected');
    await w.h.bridge.run(w.h.mission(), w.c);
    expect(started(w)).toContain(VV);
  });
});
