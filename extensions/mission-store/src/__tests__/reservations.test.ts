import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, tmpDb } from './fixtures';

const DAY = '2026-12-01';
const NOW = Date.parse('2026-12-01T10:00:00Z');
const FUTURE = '2026-12-01T11:00:00.000Z';
let n = 0;
const req = (
  over: Partial<{
    missionId: string;
    day: string;
    usd: number;
    holder: string;
    expiresAt: string;
  }> = {},
  caps: { dayUsd: number; totalUsd?: number; globalDayUsd?: number; oneOffMaxUsd?: number } = {
    dayUsd: 10,
  },
) => ({
  id: `r${++n}`,
  missionId: over.missionId ?? 'm1',
  day: over.day ?? DAY,
  reservedUsd: over.usd ?? 1,
  holder: over.holder ?? 'pid:1',
  expiresAt: over.expiresAt ?? FUTURE,
  caps,
});
const open = (file = ':memory:', alive: (p: number) => boolean = () => true) => {
  const s = new SQLiteMissionStore(file, { now: () => NOW, isPidAlive: alive });
  return s;
};
const code = (r: { ok: boolean; code?: string }) => (r.ok ? 'ok' : r.code);

describe('reserveBudget', () => {
  it('enforces the per-mission day cap, counting holds and spend', () => {
    const s = open();
    s.insertMission(newMission());
    expect(code(s.reserveBudget(req({ usd: 6 })))).toBe('ok');
    expect(code(s.reserveBudget(req({ usd: 5 })))).toBe('day_cap');
    const held = s.reserveBudget(req({ usd: 4 }));
    expect(code(held)).toBe('ok');
    // Settling spend keeps counting it; releasing frees it.
    if (held.ok) s.settleReservation(held.reservation.id, 4);
    expect(s.spentToday(DAY, 'm1')).toEqual({ spentUsd: 4, heldUsd: 6 });
    expect(code(s.reserveBudget(req({ usd: 0.5 })))).toBe('day_cap');
    // another day is a separate cap
    expect(code(s.reserveBudget(req({ usd: 9, day: '2026-12-02' })))).toBe('ok');
  });

  it('enforces the total cap across days and the one-off cap, and absent spend = 0', () => {
    const s = open();
    s.insertMission(newMission());
    const caps = { dayUsd: 10, totalUsd: 12, oneOffMaxUsd: 8 };
    expect(code(s.reserveBudget(req({ usd: 9 }, caps)))).toBe('one_off_cap');
    expect(code(s.reserveBudget(req({ usd: 8 }, caps)))).toBe('ok');
    expect(code(s.reserveBudget(req({ usd: 5, day: '2026-12-02' }, caps)))).toBe('total_cap');
    expect(code(s.reserveBudget(req({ usd: 0.01 }, { dayUsd: 0 })))).toBe('day_cap');
  });

  it('enforces the cross-mission day ceiling', () => {
    const s = open();
    s.insertMission(newMission('m1'));
    s.insertMission(newMission('m2'));
    const caps = { dayUsd: 10, globalDayUsd: 10 };
    expect(code(s.reserveBudget(req({ missionId: 'm1', usd: 7 }, caps)))).toBe('ok');
    const r = s.reserveBudget(req({ missionId: 'm2', usd: 4 }, caps));
    expect(r).toMatchObject({ ok: false, code: 'global_day_cap', capUsd: 10, usedUsd: 7 });
    expect(code(s.reserveBudget(req({ missionId: 'm2', usd: 3 }, caps)))).toBe('ok');
    expect(s.spentToday(DAY)).toEqual({ spentUsd: 0, heldUsd: 10 });
  });

  it('two store handles on one file cannot both reserve the last dollars', () => {
    const file = tmpDb();
    const a = open(file);
    const b = open(file);
    a.insertMission(newMission());
    const caps = { dayUsd: 10 };
    expect(code(a.reserveBudget(req({ usd: 6 }, caps)))).toBe('ok');
    expect(code(b.reserveBudget(req({ usd: 6 }, caps)))).toBe('day_cap');
    expect(code(b.reserveBudget(req({ usd: 4 }, caps)))).toBe('ok');
    expect(code(a.reserveBudget(req({ usd: 0.5 }, caps)))).toBe('day_cap');
  });

  it('ignores a dead holder and an expired hold, and a released hold', () => {
    const s = open(':memory:', (pid) => pid !== 99);
    s.insertMission(newMission());
    const caps = { dayUsd: 10 };
    expect(code(s.reserveBudget(req({ usd: 10, holder: 'pid:99' }, caps)))).toBe('ok');
    // pid 99 is dead: its hold no longer counts
    expect(code(s.reserveBudget(req({ usd: 10, holder: 'pid:1' }, caps)))).toBe('ok');
    expect(code(s.reserveBudget(req({ usd: 1 }, caps)))).toBe('day_cap');
    const exp = open(':memory:');
    exp.insertMission(newMission());
    expect(
      code(exp.reserveBudget(req({ usd: 10, expiresAt: '2026-12-01T09:00:00.000Z' }, caps))),
    ).toBe('ok');
    expect(code(exp.reserveBudget(req({ usd: 10 }, caps)))).toBe('ok');
    const rel = exp.reserveBudget(req({ usd: 0.5 }, { dayUsd: 10.5 }));
    if (rel.ok) expect(exp.releaseReservation(rel.reservation.id)?.state).toBe('released');
    expect(exp.spentToday(DAY).heldUsd).toBe(10);
  });

  it('settle and release act only on held rows; invalid amounts throw', () => {
    const s = open();
    s.insertMission(newMission());
    const r = s.reserveBudget(req({ usd: 2 }));
    if (!r.ok) throw new Error('expected ok');
    expect(s.settleReservation(r.reservation.id, 1.5)).toMatchObject({
      state: 'spent',
      spentUsd: 1.5,
    });
    expect(s.settleReservation(r.reservation.id, 1)).toBeNull();
    expect(s.releaseReservation(r.reservation.id)).toBeNull();
    expect(() => s.reserveBudget(req({ usd: -1 }))).toThrow('invalid_reservation');
    expect(() => s.reserveBudget(req({ usd: Number.NaN }))).toThrow('invalid_reservation');
  });
});
