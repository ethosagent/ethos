import type Database from '@ethosagent/sqlite';
import type {
  MissionDaySpend,
  MissionReservation,
  NewBudgetReservation,
  ReserveBudgetResult,
} from '@ethosagent/types';
import { RESERVATION_COLS } from './rows';

// Budget reservation statements. Every function runs inside the caller's `BEGIN IMMEDIATE`
// transaction (`SQLiteMissionStore.write`); none opens its own.

const EPSILON = 1e-9;
export const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const finiteNonNegative = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** Who took a hold: `process.pid` plus a token fresh at every store open. */
export interface HolderId {
  pid: number;
  token: string;
}

export function selectReservation(db: Database.Database, id: string): MissionReservation | null {
  const row = db
    .prepare(`SELECT ${RESERVATION_COLS} FROM mission_reservations WHERE id = ?`)
    .get(id);
  return row === undefined ? null : (row as MissionReservation);
}

/**
 * Committed spend and counted holds for a scope. A hold counts while unexpired, or while any
 * `intent` or `unresolved` action references it (the effect may still be running or may have
 * happened): expiry and a dead holder never free money an in-doubt action may have spent.
 */
export function sumReservations(
  db: Database.Database,
  scope: { missionId?: string; day?: string },
  now: string,
): MissionDaySpend {
  const conds: string[] = [];
  const params: string[] = [];
  if (scope.missionId !== undefined) {
    conds.push('mission_id = ?');
    params.push(scope.missionId);
  }
  if (scope.day !== undefined) {
    conds.push('day = ?');
    params.push(scope.day);
  }
  const and = conds.length > 0 ? ` AND ${conds.join(' AND ')}` : '';
  const held = db
    .prepare(
      `SELECT COALESCE(SUM(reserved_usd), 0) AS n FROM mission_reservations
       WHERE state = 'held' AND (expires_at > ? OR EXISTS (SELECT 1 FROM mission_actions a
         WHERE a.reservation_id = mission_reservations.id AND a.state IN ('intent','unresolved')))${and}`,
    )
    .get(now, ...params) as { n: number };
  const spent = db
    .prepare(
      `SELECT COALESCE(SUM(spent_usd), 0) AS n FROM mission_reservations WHERE state = 'spent'${and}`,
    )
    .get(...params) as { n: number };
  return { spentUsd: spent.n, heldUsd: held.n };
}

/** The cap checks, then the `held` row. `now` is the store clock as ISO. Throws on invalid input. */
export function reserveBudgetRow(
  db: Database.Database,
  i: NewBudgetReservation,
  now: string,
  holder: HolderId,
): ReserveBudgetResult {
  const { caps } = i;
  const usd = i.reservedUsd;
  if (!finiteNonNegative(usd)) throw new Error('invalid_reservation');
  if (
    !finiteNonNegative(caps.dayUsd) ||
    [caps.totalUsd, caps.globalDayUsd, caps.oneOffMaxUsd].some(
      (c) => c !== undefined && !finiteNonNegative(c),
    )
  )
    throw new Error('invalid_caps');
  if (!Number.isFinite(Date.parse(i.expiresAt))) throw new Error('invalid_expiry');
  const today = now.slice(0, 10);
  if (i.day !== undefined && i.day !== today) throw new Error('reservation_day_mismatch');
  const refuse = (
    code: 'one_off_cap' | 'day_cap' | 'total_cap' | 'global_day_cap' | 'no_global_ceiling',
    capUsd: number,
    usedUsd: number,
  ): ReserveBudgetResult => ({ ok: false, code, capUsd, usedUsd });
  const used = (scope: { missionId?: string; day?: string }): number => {
    const r = sumReservations(db, scope, now);
    return r.spentUsd + r.heldUsd;
  };
  // Fail closed: with no constitution ceiling configured there is nothing to enforce it against.
  if (usd > 0 && caps.globalDayUsd === undefined) return refuse('no_global_ceiling', 0, 0);
  if (caps.oneOffMaxUsd !== undefined && usd > caps.oneOffMaxUsd + EPSILON)
    return refuse('one_off_cap', caps.oneOffMaxUsd, 0);
  const dayUsed = used({ missionId: i.missionId, day: today });
  if (dayUsed + usd > caps.dayUsd + EPSILON) return refuse('day_cap', caps.dayUsd, dayUsed);
  if (caps.totalUsd !== undefined) {
    const totalUsed = used({ missionId: i.missionId });
    if (totalUsed + usd > caps.totalUsd + EPSILON)
      return refuse('total_cap', caps.totalUsd, totalUsed);
  }
  if (caps.globalDayUsd !== undefined) {
    const globalUsed = used({ day: today });
    if (globalUsed + usd > caps.globalDayUsd + EPSILON)
      return refuse('global_day_cap', caps.globalDayUsd, globalUsed);
  }
  db.prepare(
    `INSERT INTO mission_reservations (id, mission_id, day, reserved_usd, holder, created_at, expires_at,
       state, holder_pid, holder_token) VALUES (?,?,?,?,?,?,?,'held',?,?)`,
  ).run(
    i.id,
    i.missionId,
    today,
    usd,
    `pid:${holder.pid}:${holder.token}`,
    now,
    i.expiresAt,
    holder.pid,
    holder.token,
  );
  const reservation = selectReservation(db, i.id);
  if (!reservation) throw new Error(`reservation not found: ${i.id}`);
  return { ok: true, reservation };
}

/** `held` to `spent`; the number of rows changed. */
export function settleReservationRow(db: Database.Database, id: string, spentUsd: number): number {
  return db
    .prepare(
      "UPDATE mission_reservations SET state = 'spent', spent_usd = ? WHERE id = ? AND state = 'held'",
    )
    .run(spentUsd, id).changes;
}

/** `held` to `released`, unless a linked action is in doubt (`intent`, `unresolved`) or happened (`done`). */
export function releaseReservationRow(db: Database.Database, id: string): number {
  return db
    .prepare(
      `UPDATE mission_reservations SET state = 'released' WHERE id = ? AND state = 'held'
       AND NOT EXISTS (SELECT 1 FROM mission_actions a WHERE a.reservation_id = ?
         AND a.state IN ('intent','unresolved','done'))`,
    )
    .run(id, id).changes;
}
