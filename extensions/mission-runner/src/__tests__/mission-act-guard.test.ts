// Task 2.1: MissionActGuard is the one answer to "may this mission act right now?" (enforcer:
// act/guard.ts, MissionActGuard.check). Read only: it never pauses, it calls onStale.
import type { Constitution } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MissionActGuard, type MissionActGuardDeps } from '../act/guard';
import { activation, charterDoc, makeService, OWNER, yamlOf } from './fixtures';

const CONSTITUTION: Constitution = { missions: { enabled: true, maxLevel: 4 } };

async function setup(level: 0 | 1 | 2 | 3 | 4 = 1, over: Partial<MissionActGuardDeps> = {}) {
  const made = makeService();
  const yaml = yamlOf(charterDoc({ id: 'm1', level, grant: {}, workspace: { provider: 'e2b' } }));
  const saved = await made.service.save({ yaml, actor: OWNER });
  if (!saved.ok) throw new Error(saved.message);
  made.machine.transition('m1', activation(made, 'm1'), OWNER.id);
  let constitution = CONSTITUTION;
  const stale: Array<[string, string]> = [];
  const guard = new MissionActGuard({
    store: made.store,
    charters: made.service,
    constitution: async () => constitution,
    posture: async () => ({ ok: true }),
    maxAvailableLevel: 4,
    onStale: (id, code) => stale.push([id, code]),
    now: () => new Date('2026-12-02T00:00:00Z'),
    timeZone: () => 'UTC',
    ...over,
  });
  return {
    made,
    guard,
    stale,
    yaml,
    setConstitution: (c: Constitution) => {
      constitution = c;
    },
  };
}

describe('MissionActGuard.check', () => {
  it('passes an active, enabled, unexpired, validly chartered mission', async () => {
    const { guard, stale } = await setup();
    const r = await guard.check('m1');
    expect(r.ok).toBe(true);
    expect(stale).toEqual([]);
  });

  it('kill switch off: refuses, and reads the constitution fresh each call', async () => {
    const { guard, setConstitution, stale } = await setup();
    expect((await guard.check('m1')).ok).toBe(true);
    setConstitution({ missions: { enabled: false } });
    expect(await guard.check('m1')).toMatchObject({ ok: false, code: 'missions_disabled' });
    expect(stale).toEqual([['m1', 'missions_disabled']]);
    // An unknown mission id is refused the same way but fires nothing: no mission to revalidate.
    expect(await guard.check('nope')).toMatchObject({ ok: false, code: 'missions_disabled' });
    expect(stale).toEqual([['m1', 'missions_disabled']]);
    setConstitution(CONSTITUTION);
    expect((await guard.check('m1')).ok).toBe(true);
  });

  it('a paused mission is refused, without onStale (nothing to revalidate)', async () => {
    const { made, guard, stale } = await setup();
    made.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'x' } },
      OWNER.id,
    );
    expect(await guard.check('m1')).toEqual({ ok: false, code: 'mission_paused' });
    expect(stale).toEqual([]);
  });

  it('an unknown mission is mission_not_found', async () => {
    const { guard } = await setup();
    expect(await guard.check('nope')).toEqual({ ok: false, code: 'mission_not_found' });
  });

  it('a charter file edited outside the service (sha differs): refuses and calls onStale', async () => {
    const { made, guard, stale, yaml } = await setup();
    const row = made.store.getMission('m1');
    await made.storage.writeAtomic(row?.charterPath ?? '', `${yaml}\n# edited\n`);
    expect(await guard.check('m1')).toEqual({ ok: false, code: 'charter_changed' });
    expect(stale).toEqual([['m1', 'charter_changed']]);
    // read only: the guard did not pause it
    expect(made.store.getMission('m1')?.state).toBe('active');
  });

  it('a charter that no longer passes the constitution refuses charter_invalid', async () => {
    const { guard, setConstitution, stale } = await setup();
    setConstitution({ missions: { enabled: true, maxLevel: 0 } });
    const r = await guard.check('m1');
    expect(r).toMatchObject({ ok: false, code: 'charter_invalid' });
    expect(stale[0]?.[1]).toBe('charter_invalid');
  });

  it('stop.ends_on yesterday in the charter zone refuses mission_expired; today is still live', async () => {
    const day = (iso: string) => new Date(iso);
    const a = await setup(1, { now: () => day('2027-03-02T12:00:00Z') });
    expect(await a.guard.check('m1')).toEqual({ ok: false, code: 'mission_expired' });
    const b = await setup(1, { now: () => day('2027-03-01T12:00:00Z') });
    expect((await b.guard.check('m1')).ok).toBe(true);
  });

  it('the zone decides the day', async () => {
    // 2027-03-02T03:00Z is still 2027-03-01 in Los Angeles
    const a = await setup(1, {
      now: () => new Date('2027-03-02T03:00:00Z'),
      timeZone: () => 'America/Los_Angeles',
    });
    expect((await a.guard.check('m1')).ok).toBe(true);
  });

  it('level 1 with no posture port refuses posture_unchecked (fail closed)', async () => {
    const { guard, stale } = await setup(1, { posture: undefined });
    expect(await guard.check('m1')).toEqual({ ok: false, code: 'posture_unchecked' });
    expect(stale).toEqual([['m1', 'posture_unchecked']]);
  });

  it('a failing posture refuses with its own code', async () => {
    const { guard } = await setup(1, {
      posture: async () => ({ ok: false, code: 'posture_local' }),
    });
    expect(await guard.check('m1')).toEqual({ ok: false, code: 'posture_local' });
  });

  // The production cap (`MAX_AVAILABLE_LEVEL` = 3): the seam is unset, so the real default applies.
  it('without the test seam a level 3 mission acts and a level 4 charter is charter_invalid', async () => {
    const l3 = await setup(3, { maxAvailableLevel: undefined });
    expect((await l3.guard.check('m1')).ok).toBe(true);
    const l4 = await setup(4, { maxAvailableLevel: undefined });
    expect(await l4.guard.check('m1')).toMatchObject({
      ok: false,
      code: 'charter_invalid',
      reasons: ['level_not_available'],
    });
    expect(l4.stale).toEqual([['m1', 'charter_invalid']]);
  });

  it('level 0 needs no posture', async () => {
    const { guard } = await setup(0, { posture: undefined });
    expect((await guard.check('m1')).ok).toBe(true);
  });
});
