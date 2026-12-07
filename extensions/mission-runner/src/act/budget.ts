import { randomUUID } from 'node:crypto';
import type {
  MissionActor,
  MissionBudgetCaps,
  MissionBudgetRefusalCode,
  MissionLedgerStore,
  MissionReservation,
} from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';

/**
 * Mission spend reservations. What is guaranteed, and where it stops:
 * - On one host, counted holds + committed spend of a mission never pass its `grant.spend.usd_per_day`
 *   (per UTC day), `usd_total` and `one_off_max_usd`, and of ALL missions never pass the constitution's
 *   `missions.maxUsdPerDay`, even with two processes reserving at once. Enforcer:
 *   `MissionBudget.reserve` -> `SQLiteMissionStore.reserveBudget`, which validates the caps, derives the
 *   UTC day and the holder, checks and inserts inside one `BEGIN IMMEDIATE`. Pinned by
 *   `mission-store/src/__tests__/reservations.test.ts` (two handles on one file) and
 *   `__tests__/mission-reservations.test.ts`.
 * - Fail closed: a non-finite or negative cap throws `invalid_caps`; an absent constitution ceiling
 *   refuses every reservation above 0 as `no_global_ceiling` (same tests).
 * - A hold counts until it expires (`ttlMs`), AND for as long as an `intent` or `unresolved` action
 *   references it (`reservationId` on `MissionActionLedger.record`): a crash, a dead process or an
 *   expiry never frees money an in-doubt effect may have spent. An `unresolved` action therefore holds
 *   its money until the owner decides (limitation: there is no owner-release path yet).
 * - A hold is released only when its linked action `failed` (or there is none); a linked action that
 *   is `done` settles the hold as spent (`MissionActionLedger.settle`; with an unknown cost,
 *   spent = reserved).
 * - Spending MORE than was reserved is allowed (the money is gone) and is recorded: `settle` appends an
 *   `fyi` event with `code: budget_overspent`. Every reserve, refusal, settle and release is a
 *   `mission_events` row written in the same transaction (`mission-reservations.test.ts`).
 * - Budget market (D18): `MissionBudget.shares` splits `missions.maxUsdPerDay` across the active missions
 *   toward progress per dollar with a 10% floor each (`progressShares`); with `deps.market`, `reserve`
 *   caps a mission's day at its share (never above its grant). A dead holder's hold is released by
 *   `releaseDead` (also run by `reserve`). Pinned by `__tests__/budget-market.test.ts`. Not wired yet:
 *   nothing in `packages/wiring` passes `market` (Task 5.3 scheduling).
 * Limitations: one `missions.db` per host, so nothing is enforced across hosts; the budget day is the UTC
 * date of the store's clock, not the mission's timezone. Only this file names `reserveBudget`, `settleReservation` and `releaseReservation`
 * (`__tests__/single-owner.test.ts`).
 */

export interface BudgetDeps {
  /** The ledger view of the SAME raw store handle `audit` writes through, so `atomic` covers both. */
  store: MissionLedgerStore;
  audit: MissionAudit;
  /** The mission's caps now: its grant spend (absent = `dayUsd: 0`) and the constitution's ceiling. Read before the transaction. */
  caps: (missionId: string) => Promise<MissionBudgetCaps>;
  now?: () => number;
  newId?: () => string;
  /**
   * The budget market. Absent: no market cap (`reserve` still releases the reserving mission's dead
   * holders). Present: `progress()` lists the ACTIVE missions, `reserve` also releases dead holders of those
   * missions, then lowers `caps.dayUsd` to `share x caps.globalDayUsd`
   * (`globalDayUsd` is `missions.maxUsdPerDay`) when the reserving mission is in the list. The share only
   * lowers the grant's day cap, never raises it; the store enforces it as `day_cap` in the same transaction.
   */
  market?: { progress: () => Promise<MissionProgress[]> };
}

export interface ReserveInput {
  missionId: string;
  actor: MissionActor;
  usd: number;
  /** How long the hold counts when no action links it. */
  ttlMs: number;
  /** The hold's id (default: a random one). A caller that must find it again keys it (`goal-hold.ts`). */
  id?: string;
}

export type ReserveOutcome =
  | { ok: true; reservation: MissionReservation }
  | { ok: false; code: MissionBudgetRefusalCode; capUsd: number; usedUsd: number };

const EPSILON = 1e-9;

/** The smallest share of `missions.maxUsdPerDay` an active mission gets. */
export const MARKET_FLOOR = 0.1;

/** Points per unit of progress: an achieved version outweighs a passed milestone outweighs a done item. */
const POINTS = { achievedVersion: 5, passedMilestone: 2, doneBacklog: 1 } as const;

/**
 * What one active mission has produced and cost, read by the caller from existing state:
 * - `spentUsd`: all committed spend, i.e. the sum of `spentUsd` over its `spent` reservations.
 * - `achievedVersions`: `MissionVersion`s in state `achieved`.
 * - `passedMilestones`: `Milestone`s in state `passed`.
 * - `doneBacklog`: `BacklogItem`s in state `done`.
 * Non-finite or negative numbers count as 0.
 */
export interface MissionProgress {
  missionId: string;
  spentUsd: number;
  achievedVersions: number;
  passedMilestones: number;
  doneBacklog: number;
}

const nonNeg = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

/** Weighted progress: 5 per achieved version, 2 per passed milestone, 1 per done backlog item. */
export function missionProgressPoints(p: MissionProgress): number {
  return (
    POINTS.achievedVersion * nonNeg(p.achievedVersions) +
    POINTS.passedMilestone * nonNeg(p.passedMilestones) +
    POINTS.doneBacklog * nonNeg(p.doneBacklog)
  );
}

/**
 * Splits 1.0 across the active missions toward progress per dollar. A mission's rate is
 * `(points + 1) / (spentUsd + 1)` (the +1s keep a new or free mission finite and comparable); its share is
 * `MARKET_FLOOR + (1 - n * MARKET_FLOOR) * rate / sum(rates)`, so every share is at least 10% and they sum to 1.
 * With 10 or more missions the floor cannot hold for all, so the split is equal (1/n).
 * Pinned by `__tests__/budget-market.test.ts`.
 */
export function progressShares(missions: readonly MissionProgress[]): Map<string, number> {
  const n = missions.length;
  const out = new Map<string, number>();
  if (n === 0) return out;
  const spare = 1 - n * MARKET_FLOOR;
  if (spare <= EPSILON) {
    for (const m of missions) out.set(m.missionId, 1 / n);
    return out;
  }
  const rates = missions.map((m) => (missionProgressPoints(m) + 1) / (nonNeg(m.spentUsd) + 1));
  const total = rates.reduce((a, b) => a + b, 0);
  missions.forEach((m, i) => {
    out.set(m.missionId, MARKET_FLOOR + (spare * (rates[i] ?? 0)) / total);
  });
  return out;
}

export class MissionBudget {
  readonly #deps: BudgetDeps;

  constructor(deps: BudgetDeps) {
    this.#deps = deps;
  }

  /** Each active mission's share of `missions.maxUsdPerDay`; empty without a `market` provider. */
  async shares(): Promise<Map<string, number>> {
    return this.#deps.market ? progressShares(await this.#deps.market.progress()) : new Map();
  }

  /**
   * Releases the `held` reservations of `missionId` whose holder process is gone (`isHolderAlive`: this
   * handle's token, else `kill(pid, 0)`), however long their ttl. A hold with a linked `intent`,
   * `unresolved` or `done` action is NOT freed: `release` refuses it (`releaseReservationRow`, pinned by
   * `mission-store/src/__tests__/reservations.test.ts`). Rows with no recorded holder are skipped.
   * Limitation: a pid from another container or PID namespace reads as dead (store `isPidAlive`).
   */
  releaseDead(missionId: string, actor: MissionActor): MissionReservation[] {
    const { store } = this.#deps;
    const freed: MissionReservation[] = [];
    for (const r of store.listReservations(missionId)) {
      if (r.state !== 'held' || (r.holderPid === null && r.holderToken === null)) continue;
      if (store.isHolderAlive(r.holderPid, r.holderToken)) continue;
      const released = this.release(r.id, actor);
      if (released !== null) freed.push(released);
    }
    return freed;
  }

  async reserve(input: ReserveInput): Promise<ReserveOutcome> {
    let caps = await this.#deps.caps(input.missionId);
    const { store, audit } = this.#deps;
    this.releaseDead(input.missionId, 'system');
    if (this.#deps.market) {
      const active = await this.#deps.market.progress();
      for (const m of active)
        if (m.missionId !== input.missionId) this.releaseDead(m.missionId, 'system');
      const share = progressShares(active).get(input.missionId);
      if (share !== undefined && caps.globalDayUsd !== undefined)
        caps = { ...caps, dayUsd: Math.min(caps.dayUsd, share * caps.globalDayUsd) };
    }
    const now = this.#deps.now ?? Date.now;
    return store.atomic(() => {
      const r = store.reserveBudget({
        id: input.id ?? (this.#deps.newId ?? randomUUID)(),
        missionId: input.missionId,
        reservedUsd: input.usd,
        expiresAt: new Date(now() + input.ttlMs).toISOString(),
        caps,
      });
      audit.append({
        missionId: input.missionId,
        kind: 'fyi',
        actor: input.actor,
        payload: r.ok
          ? {
              code: 'budget_reserved',
              title: `reserved $${input.usd}`,
              reservationId: r.reservation.id,
              day: r.reservation.day,
              usd: input.usd,
            }
          : {
              code: 'budget_refused',
              title: `spend of $${input.usd} refused: ${r.code}`,
              refusal: r.code,
              capUsd: r.capUsd,
              usedUsd: r.usedUsd,
              usd: input.usd,
            },
      });
      return r;
    });
  }

  /** Records what was actually spent. Null (nothing written) when the hold is not `held`. */
  settle(reservationId: string, spentUsd: number, actor: MissionActor): MissionReservation | null {
    const { store, audit } = this.#deps;
    return store.atomic(() => {
      const settled = store.settleReservation(reservationId, spentUsd);
      if (settled === null) return null;
      const over = spentUsd > settled.reservedUsd + EPSILON;
      audit.append({
        missionId: settled.missionId,
        kind: 'fyi',
        actor,
        payload: {
          code: over ? 'budget_overspent' : 'budget_spent',
          title: over
            ? `spent $${spentUsd}, above the $${settled.reservedUsd} reserved`
            : `spent $${spentUsd} of $${settled.reservedUsd} reserved`,
          reservationId,
          reservedUsd: settled.reservedUsd,
          spentUsd,
        },
      });
      return settled;
    });
  }

  /** Frees a hold that was not used. Null when it is not `held`, or while a linked action is in doubt or done. */
  release(reservationId: string, actor: MissionActor): MissionReservation | null {
    const { store, audit } = this.#deps;
    return store.atomic(() => {
      const released = store.releaseReservation(reservationId);
      if (released === null) return null;
      audit.append({
        missionId: released.missionId,
        kind: 'fyi',
        actor,
        payload: {
          code: 'budget_released',
          title: `released $${released.reservedUsd}`,
          reservationId,
        },
      });
      return released;
    });
  }
}
