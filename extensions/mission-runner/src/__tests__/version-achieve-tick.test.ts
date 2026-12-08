// P4: the tick achieves the current version once every one of its plan items is done and the
// aggregate verifier agrees; a failed, parked or rejected item blocks it (never a silent pass), except
// an item the mission itself skipped (owner decision 3: listed as `skipped`, never silent).
// Enforcer: `MissionVersions.achieveIfDone` (with `skippedByMission`), called by `MissionRunner.#tickMission`.

import { describe, expect, it } from 'vitest';
import { type World, world } from './question-fixtures';
import { fakeVerifier, V0, V1 } from './version-fixtures';

type ItemState = 'proposed' | 'adopted' | 'in_goal' | 'done' | 'failed' | 'parked' | 'rejected';

/** v0 locked by the activation, with plan items in the given states. */
async function seeded(
  states: ItemState[],
  verdict: { passed: boolean; level: 'verified' | 'unverified' } = {
    passed: true,
    level: 'verified',
  },
) {
  const verifier = fakeVerifier(verdict);
  const w: World = world('yolo', {
    versions: [V0, V1],
    versionsDeps: { verifier: verifier.port },
  });
  expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  states.forEach((state, i) => {
    w.h.store.insertBacklogItem({
      id: `p${i}`,
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: `p${i}`,
      bodyMd: 'x',
      kind: 'other',
      rank: i + 1,
    });
    if (state !== 'proposed') w.h.store.setBacklogState(`p${i}`, state);
  });
  return { w, verifier };
}

describe('MissionVersions.achieveIfDone', () => {
  it('every plan item done and the verifier passing achieves the version, once', async () => {
    const { w, verifier } = await seeded(['done', 'done']);
    expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({ achieved: 'v0' });
    expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('achieved');
    expect(verifier.calls).toHaveLength(1);
    // The next version is now the current one: nothing to achieve, no second verifier call.
    expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({});
    expect(verifier.calls).toHaveLength(1);
  });

  it.each(['proposed', 'adopted', 'in_goal'] as const)(
    'an item still %s waits: no verifier call, no event',
    async (state) => {
      const { w, verifier } = await seeded(['done', state]);
      expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({});
      expect(verifier.calls).toEqual([]);
      expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('locked');
    },
  );

  it.each(['failed', 'parked', 'rejected'] as const)(
    'an item that ended %s blocks the version and is never verified past',
    async (state) => {
      const { w, verifier } = await seeded(['done', state]);
      expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({ blocked: 'item_not_done' });
      expect(verifier.calls).toEqual([]);
      expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('locked');
      expect(w.h.store.listEvents('m1').some((e) => e.kind === 'version_achieved')).toBe(false);
    },
  );

  it('an item the mission skipped does not block: the verifier gets it as skipped, the payload lists it', async () => {
    const { w, verifier } = await seeded(['done', 'failed']);
    w.h.machine.skipByMission('m1', 'p1', 'nothing a retry could fix');
    expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({ achieved: 'v0' });
    expect(verifier.calls[0]).toMatchObject({ skipped: ['p1'] });
    const done = w.h.store.listEvents('m1').find((e) => e.kind === 'version_achieved');
    expect(JSON.parse(done?.payloadJson ?? '{}')).toMatchObject({ skipped: ['p1'] });
  });

  it('a rejected item that is not the mission skip still blocks', async () => {
    const { w } = await seeded(['done', 'failed']);
    w.h.machine.skipByMission('m1', 'p1', 'x');
    // An owner's later decision on the item makes the skip no longer the newest decision.
    w.h.audit.append({
      missionId: 'm1',
      kind: 'decision',
      actor: 'cli',
      refStore: 'missions',
      refId: 'p1',
      payload: { decision: 'reject', item_id: 'p1' },
    });
    expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({ blocked: 'item_not_done' });
  });

  it('a version whose plan items were all skipped is never achieved here', async () => {
    const { w, verifier } = await seeded(['failed']);
    w.h.machine.skipByMission('m1', 'p0', 'x');
    expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({});
    expect(verifier.calls).toEqual([]);
  });

  it('a version with no plan items is never achieved here', async () => {
    const { w, verifier } = await seeded([]);
    expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({});
    expect(verifier.calls).toEqual([]);
  });

  it('a verifier that says no leaves it open and says why', async () => {
    const { w } = await seeded(['done'], { passed: false, level: 'verified' });
    expect(await w.versions.achieveIfDone(w.h.mission())).toEqual({ blocked: 'suite_failed' });
    expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('locked');
  });
});

describe('the tick', () => {
  it('achieves a finished version, and the next tick locks the following one', async () => {
    const { w } = await seeded(['done']);
    const res = await w.runner.tick();
    expect(res.missions[0]?.outcome).toBe('acted');
    expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('achieved');
    const next = await w.runner.tick();
    expect(next.missions[0]?.outcome).toBe('acted');
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('locked');
  });
});
