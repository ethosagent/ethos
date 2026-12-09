import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { addEvent, newMission, rawDb, tmpDb } from './fixtures';

const NOW = Date.parse('2026-12-01T10:00:00Z');
const DAY = '2026-12-01';
const FUTURE = '2026-12-01T11:00:00.000Z';
type Caps = { dayUsd: number; totalUsd?: number; globalDayUsd?: number; oneOffMaxUsd?: number };
const ROOMY: Caps = { dayUsd: 10, globalDayUsd: 100 };
let n = 0;
const req = (
  over: Partial<{ missionId: string; usd: number; expiresAt: string; day: string }> = {},
  caps: Caps = ROOMY,
) => ({
  id: `r${++n}`,
  missionId: over.missionId ?? 'm1',
  reservedUsd: over.usd ?? 1,
  expiresAt: over.expiresAt ?? FUTURE,
  ...(over.day !== undefined ? { day: over.day } : {}),
  caps,
});
const open = (file = ':memory:', clock = { t: NOW }) => {
  const s = new SQLiteMissionStore(file, { now: () => clock.t });
  if (s.getMission('m1') === null) s.insertMission(newMission());
  if (s.getMission('m2') === null) s.insertMission(newMission('m2'));
  return s;
};
const code = (r: { ok: boolean; code?: string }) => (r.ok ? 'ok' : r.code);
const exec = (s: SQLiteMissionStore, sql: string, ...p: unknown[]) =>
  rawDb(s)
    .prepare(sql)
    .run(...p);
const must = <T>(r: { ok: boolean } & T) => {
  if (!r.ok) throw new Error('expected ok');
  return r as T & { ok: true };
};

describe('reserveBudget', () => {
  it('enforces the per-mission day cap, counting holds and spend', () => {
    const s = open();
    expect(code(s.reserveBudget(req({ usd: 6 })))).toBe('ok');
    expect(code(s.reserveBudget(req({ usd: 5 })))).toBe('day_cap');
    const held = must(s.reserveBudget(req({ usd: 4 })));
    s.settleReservation((held as unknown as { reservation: { id: string } }).reservation.id, 4);
    expect(s.spentToday(DAY, 'm1')).toEqual({ spentUsd: 4, heldUsd: 6 });
    expect(code(s.reserveBudget(req({ usd: 0.5 })))).toBe('day_cap');
  });

  it('derives the UTC day from its clock and refuses a different supplied day', () => {
    const clock = { t: Date.parse('2026-12-01T23:30:00Z') };
    const s = open(':memory:', clock);
    const r = s.reserveBudget(req({ day: DAY, usd: 1 }));
    expect(r).toMatchObject({ ok: true, reservation: { day: DAY } });
    expect(() => s.reserveBudget(req({ day: '2026-12-02' }))).toThrow('reservation_day_mismatch');
    expect(() => s.reserveBudget(req({ day: 'banana' }))).toThrow('reservation_day_mismatch');
    clock.t += 60 * 60 * 1000; // 00:30 UTC next day: a fresh day cap
    expect(s.reserveBudget(req({ usd: 10 }))).toMatchObject({
      ok: true,
      reservation: { day: '2026-12-02' },
    });
    expect(() => s.spentToday('12/01')).toThrow('invalid_day');
  });

  it('derives the holder: this handle, never a caller string', () => {
    const s = open();
    const r = s.reserveBudget(req());
    if (!r.ok) throw new Error('x');
    expect(r.reservation.holder).toMatch(new RegExp(`^pid:${process.pid}:`));
    expect(r.reservation.holderPid).toBe(process.pid);
    expect(r.reservation.holderToken).toEqual(expect.any(String));
  });

  it('enforces the total cap across days and the one-off cap', () => {
    const clock = { t: NOW };
    const s = open(':memory:', clock);
    const caps = { dayUsd: 10, totalUsd: 12, oneOffMaxUsd: 8, globalDayUsd: 100 };
    expect(code(s.reserveBudget(req({ usd: 9 }, caps)))).toBe('one_off_cap');
    const first = s.reserveBudget(req({ usd: 8 }, caps));
    expect(code(first)).toBe('ok');
    if (first.ok) s.settleReservation(first.reservation.id, 8);
    clock.t += 24 * 60 * 60 * 1000;
    expect(code(s.reserveBudget(req({ usd: 5 }, caps)))).toBe('total_cap');
    expect(code(s.reserveBudget(req({ usd: 0.01 }, { dayUsd: 0, globalDayUsd: 100 })))).toBe(
      'day_cap',
    );
  });

  it('enforces the cross-mission day ceiling', () => {
    const s = open();
    const caps = { dayUsd: 10, globalDayUsd: 10 };
    expect(code(s.reserveBudget(req({ missionId: 'm1', usd: 7 }, caps)))).toBe('ok');
    expect(s.reserveBudget(req({ missionId: 'm2', usd: 4 }, caps))).toMatchObject({
      ok: false,
      code: 'global_day_cap',
      capUsd: 10,
      usedUsd: 7,
    });
    expect(code(s.reserveBudget(req({ missionId: 'm2', usd: 3 }, caps)))).toBe('ok');
    expect(s.spentToday(DAY)).toEqual({ spentUsd: 0, heldUsd: 10 });
  });

  it('S8: fails closed without a constitution ceiling; zero spend is allowed', () => {
    const s = open();
    expect(s.reserveBudget(req({ usd: 1 }, { dayUsd: 10 }))).toMatchObject({
      ok: false,
      code: 'no_global_ceiling',
    });
    expect(code(s.reserveBudget(req({ usd: 0 }, { dayUsd: 10 })))).toBe('ok');
  });

  it('B3: refuses non-finite or negative caps and amounts inside the transaction, writing nothing', () => {
    const s = open();
    for (const caps of [
      { dayUsd: Number.NaN, globalDayUsd: 100 },
      { dayUsd: Number.POSITIVE_INFINITY, globalDayUsd: 100 },
      { dayUsd: -1, globalDayUsd: 100 },
      {} as Caps,
      { dayUsd: 10, globalDayUsd: Number.NaN },
      { dayUsd: 10, globalDayUsd: 100, totalUsd: -5 },
      { dayUsd: 10, globalDayUsd: 100, oneOffMaxUsd: Number.POSITIVE_INFINITY },
    ])
      expect(() => s.reserveBudget(req({ usd: 1e6 }, caps)), JSON.stringify(caps)).toThrow(
        'invalid_caps',
      );
    expect(() => s.reserveBudget(req({ usd: -1 }))).toThrow('invalid_reservation');
    expect(() => s.reserveBudget(req({ usd: Number.NaN }))).toThrow('invalid_reservation');
    expect(() => s.reserveBudget(req({ expiresAt: 'tomorrow-ish' }))).toThrow('invalid_expiry');
    expect(s.listReservations('m1')).toEqual([]);
  });

  it('two store handles on one file cannot both reserve the last dollars', () => {
    const file = tmpDb();
    const a = open(file);
    const b = open(file);
    const caps = { dayUsd: 10, globalDayUsd: 100 };
    expect(code(a.reserveBudget(req({ usd: 6 }, caps)))).toBe('ok');
    expect(code(b.reserveBudget(req({ usd: 6 }, caps)))).toBe('day_cap');
    expect(code(b.reserveBudget(req({ usd: 4 }, caps)))).toBe('ok');
    expect(code(a.reserveBudget(req({ usd: 0.5 }, caps)))).toBe('day_cap');
  });

  it('B1/B2: a hold counts until it expires; a linked intent or unresolved action keeps it counted', () => {
    const hold = (s: SQLiteMissionStore) =>
      must(s.reserveBudget(req({ usd: 10, expiresAt: '2026-12-01T10:30:00.000Z' }))) as unknown as {
        reservation: { id: string };
      };
    const link = (s: SQLiteMissionStore, reservationId: string) =>
      s.recordActionIntent({
        id: 'a1',
        missionId: 'm1',
        toolName: 'pay',
        actionClass: 'payment',
        target: 't',
        reversible: false,
        eventId: addEvent(s, 'e1'),
        reservationId,
      });
    // Unlinked: past its expiry it stops counting.
    const c1 = { t: NOW };
    const s1 = open(':memory:', c1);
    hold(s1);
    expect(s1.spentToday(DAY).heldUsd).toBe(10);
    c1.t += 60 * 60 * 1000;
    expect(s1.spentToday(DAY).heldUsd).toBe(0);
    // Linked to an intent: still counted after expiry, and a new reservation is refused.
    const c2 = { t: NOW };
    const s2 = open(':memory:', c2);
    const h2 = hold(s2);
    link(s2, h2.reservation.id);
    c2.t += 60 * 60 * 1000;
    expect(s2.spentToday(DAY).heldUsd).toBe(10);
    expect(code(s2.reserveBudget(req({ usd: 1 })))).toBe('day_cap');
    // Unresolved keeps it, and the hold cannot be released.
    s2.settleAction('a1', { state: 'unresolved' });
    expect(s2.spentToday(DAY).heldUsd).toBe(10);
    expect(s2.releaseReservation(h2.reservation.id)).toBeNull();
    // A failed linked action stops counting once the hold expired.
    const c3 = { t: NOW };
    const s3 = open(':memory:', c3);
    const h3 = hold(s3);
    link(s3, h3.reservation.id);
    s3.settleAction('a1', { state: 'failed' });
    c3.t += 60 * 60 * 1000;
    expect(s3.spentToday(DAY).heldUsd).toBe(0);
  });

  it('release is refused while a linked action is intent, unresolved or done; allowed once it failed', () => {
    const s = open();
    const link = (id: string) => {
      const r = must(s.reserveBudget(req({ usd: 1 }))) as unknown as {
        reservation: { id: string };
      };
      s.recordActionIntent({
        id,
        missionId: 'm1',
        toolName: 'pay',
        actionClass: 'payment',
        target: id,
        reversible: false,
        eventId: addEvent(s, `e-${id}`),
        reservationId: r.reservation.id,
      });
      return r.reservation.id;
    };
    const a = link('a');
    expect(s.releaseReservation(a)).toBeNull();
    s.settleAction('a', { state: 'done' });
    expect(s.releaseReservation(a)).toBeNull();
    const b = link('b');
    s.settleAction('b', { state: 'failed' });
    expect(s.releaseReservation(b)?.state).toBe('released');
    expect(() =>
      s.recordActionIntent({
        id: 'c',
        missionId: 'm2',
        toolName: 'p',
        actionClass: 'payment',
        target: 'c',
        reversible: false,
        eventId: addEvent(s, 'e-c', 'm2'),
        reservationId: a,
      }),
    ).toThrow();
  });

  it('settle and release act only on held rows; settling above the hold is allowed', () => {
    const s = open();
    const r = must(s.reserveBudget(req({ usd: 2 }))) as unknown as { reservation: { id: string } };
    expect(s.settleReservation(r.reservation.id, 3)).toMatchObject({ state: 'spent', spentUsd: 3 });
    expect(s.settleReservation(r.reservation.id, 1)).toBeNull();
    expect(s.releaseReservation(r.reservation.id)).toBeNull();
    expect(() => s.settleReservation('x', -1)).toThrow('invalid_spend');
    expect(s.getReservation(r.reservation.id)?.state).toBe('spent');
  });

  it('S4 triggers: no delete or replace, spent and released are final, amount and day never change', () => {
    const s = open();
    const a = must(s.reserveBudget(req({ usd: 1 }))) as unknown as { reservation: { id: string } };
    const b = must(s.reserveBudget(req({ usd: 1 }))) as unknown as { reservation: { id: string } };
    expect(() => exec(s, 'DELETE FROM mission_reservations')).toThrow(/immutable/);
    expect(() =>
      exec(
        s,
        `INSERT OR REPLACE INTO mission_reservations (id, mission_id, day, reserved_usd, holder, created_at, expires_at) VALUES ('${a.reservation.id}','m1','2026-12-01',0,'x','a','b')`,
      ),
    ).toThrow(/already exists/);
    for (const set of [
      'reserved_usd = 0',
      "day = '2020-01-01'",
      "mission_id = 'm2'",
      "holder = 'x'",
      'rowid = 77',
    ])
      expect(
        () => exec(s, `UPDATE mission_reservations SET ${set} WHERE id = ?`, a.reservation.id),
        set,
      ).toThrow(/immutable/);
    s.settleReservation(a.reservation.id, 1);
    s.releaseReservation(b.reservation.id);
    for (const id of [a.reservation.id, b.reservation.id]) {
      expect(() =>
        exec(s, "UPDATE mission_reservations SET state = 'held' WHERE id = ?", id),
      ).toThrow(/final/);
      expect(() =>
        exec(s, 'UPDATE mission_reservations SET spent_usd = 0 WHERE id = ?', id),
      ).toThrow(/final/);
    }
  });
});
