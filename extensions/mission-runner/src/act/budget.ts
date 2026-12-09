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
 *   toward progress per dollar with a floor each (`progressShares`); with `deps.market`, `reserve`
 *   caps a mission's day at its share (never above its grant; a mission the provider does not list gets
 *   the floor share for n+1 missions, `min(MARKET_FLOOR, 1 / (2 (n + 1)))`). Shares are computed outside the transaction (fair-share drift only; the
 *   global cap stays atomic, see the first bullet). `reserve` never releases a hold; only `releaseDead`
 *   frees one, and only a PROVEN unused one (see its doc). Pinned by `__tests__/budget-market.test.ts`.
 *   Limitation: progress counts are model-declared lifetime totals (no rolling window yet).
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
   * The budget market. Absent: no market cap. Present: `progress()` lists the ACTIVE missions and
   * `reserve` lowers `caps.dayUsd` to `share x caps.globalDayUsd` (`globalDayUsd` is
   * `missions.maxUsdPerDay`); a reserving mission missing from the list gets the floor share for n+1 missions.
   * The share only lowers the grant's day cap, never raises it; the store enforces it as `day_cap` in the
   * same transaction.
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
 * - `heldUsd` (optional): its live held dollars (`MissionDaySpend.heldUsd`); counted as cost in the
 *   rate, so a mission cannot look cheap by holding money it has not settled yet.
 * - `achievedVersions`: `MissionVersion`s in state `achieved`.
 * - `passedMilestones`: `Milestone`s in state `passed`.
 * - `doneBacklog`: `BacklogItem`s in state `done`.
 * Non-finite or negative numbers count as 0.
 */
export interface MissionProgress {
  missionId: string;
  spentUsd: number;
  heldUsd?: number;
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

/** The mission's cost for the rate: committed spend plus live held dollars (so unspent holds cannot game it). */
const costUsd = (p: MissionProgress): number => nonNeg(p.spentUsd) + nonNeg(p.heldUsd ?? 0);

/**
 * Splits at most 1.0 across the active missions toward progress per dollar. A mission's rate is
 * `(points + 1) / (spentUsd + heldUsd + 1)` (the +1s keep a new or free mission finite and comparable); its
 * share is `floor + (1 - n * floor) * rate / sum(rates)` with `floor = min(MARKET_FLOOR, 1 / (2n))`, so
 * every share is at least the floor, the spare is at least half even at n >= 10 (progress keeps moving
 * shares), and the shares sum to at most 1. A non-finite rate or share becomes the floor share. A
 * duplicate `missionId` is dropped (first wins). Pinned by `__tests__/budget-market.test.ts`.
 * Limitations: done-items, milestones and versions are model-declared and lifetime totals (no rolling
 * window yet), so a mission can inflate its share by declaring work done.
 */
export function progressShares(input: readonly MissionProgress[]): Map<string, number> {
  const seen = new Set<string>();
  const missions = input.filter((m) => !seen.has(m.missionId) && seen.add(m.missionId));
  const n = missions.length;
  const out = new Map<string, number>();
  if (n === 0) return out;
  const floor = Math.min(MARKET_FLOOR, 1 / (2 * n));
  const spare = 1 - n * floor;
  const rates = missions.map((m) => {
    const rate = (missionProgressPoints(m) + 1) / (costUsd(m) + 1);
    return Number.isFinite(rate) ? rate : 0;
  });
  const total = rates.reduce((a, b) => a + b, 0);
  missions.forEach((m, i) => {
    const share = floor + (spare * (rates[i] ?? 0)) / total;
    out.set(m.missionId, Number.isFinite(share) ? share : floor);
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
   * Releases the `held` reservations of `missionId` that are PROVEN unused: the holder process is gone
   * (`isHolderAlive`: this handle's token, else `kill(pid, 0)`), no action row links the hold, and the
   * id is not a goal hold (`goalhold:*`, `goal-hold.ts`) or a wake hold (`wake:*`, `wake-queue.ts`):
   * those back spend (a running goal, a fired wake turn) that no `mission_actions` row records, so
   * "holder dead" does not prove the money unspent. Fail closed: anything not proven stays held until
   * its ttl or its own settle. Enforcer: this method; pinned by `__tests__/budget-market.test.ts`
   * ("a dead-holder goal hold", "wake hold", "plain unlinked hold"). The store also refuses to release
   * a hold with an in-doubt linked action (`releaseReservationRow`, `reservations.test.ts`).
   * Rows with no recorded holder are skipped. Nothing in `reserve` calls this: reserving never frees money.
   * Limitation: a pid from another container or PID namespace reads as dead (store `isPidAlive`), so a
   * plain unlinked hold of a live foreign holder could be released; every unlinked-plain-hold taker
   * (`tools-missions/deploy.ts`) links its action at once.
   */
  releaseDead(missionId: string, actor: MissionActor): MissionReservation[] {
    const { store } = this.#deps;
    const freed: MissionReservation[] = [];
    const linked = new Set(
      store
        .listActions(missionId)
        .flatMap((a) => (a.reservationId === null ? [] : [a.reservationId])),
    );
    for (const r of store.listReservations(missionId)) {
      if (r.state !== 'held' || (r.holderPid === null && r.holderToken === null)) continue;
      if (linked.has(r.id) || r.id.startsWith('goalhold:') || r.id.startsWith('wake:')) continue;
      if (store.isHolderAlive(r.holderPid, r.holderToken)) continue;
      const released = this.release(r.id, actor);
      if (released !== null) freed.push(released);
    }
    return freed;
  }

  /** The mission's caps with the market share applied to its day cap (what `reserve` checks against). */
  async #capsNow(missionId: string): Promise<MissionBudgetCaps> {
    const caps = await this.#deps.caps(missionId);
    if (
      !this.#deps.market ||
      caps.globalDayUsd === undefined ||
      !Number.isFinite(caps.globalDayUsd)
    ) {
      return caps;
    }
    // Fails closed: a mission the provider does not list gets the floor share, not its full grant.
    // Shares are read outside the store transaction: a stale list drifts fair share only; the
    // global cap stays atomic in `reserveBudgetRow` (BEGIN IMMEDIATE, `reservations.test.ts`).
    // An absent mission gets the floor it would have as the n+1th (`budget-market.test.ts`, "a
    // mission absent from a crowded list ..."), so the listed shares plus its own stay within 1.
    const listed = progressShares(await this.#deps.market.progress());
    const share = listed.get(missionId) ?? Math.min(MARKET_FLOOR, 1 / (2 * (listed.size + 1)));
    return { ...caps, dayUsd: Math.min(caps.dayUsd, share * caps.globalDayUsd) };
  }

  /**
   * The most one new hold of `missionId` could take now: the least of its day left (market share applied),
   * its total left, its one-off cap and the all-missions day left; never below 0, `Infinity` with no cap.
   * ADVISORY (it sizes a goal's hold, `sizeGoalHold`): `reserve` stays the race-free check. Pinned by
   * `bridge-budget.test.ts` ("sizes the hold").
   */
  async room(missionId: string): Promise<number> {
    return (await this.roomLimit(missionId)).usd;
  }

  /** `room` and the limit that sets it (`day`: the mission's day; `global_day`: all missions' day); `day` when no cap binds. */
  async roomLimit(
    missionId: string,
  ): Promise<{ usd: number; limit: 'day' | 'one_off' | 'total' | 'global_day' }> {
    const caps = await this.#capsNow(missionId);
    const { store } = this.#deps;
    const nowMs = (this.#deps.now ?? Date.now)();
    const day = new Date(nowMs).toISOString().slice(0, 10);
    const used = (d: { spentUsd: number; heldUsd: number }) => d.spentUsd + d.heldUsd;
    let room = caps.dayUsd - used(store.spentToday(day, missionId));
    let limit: 'day' | 'one_off' | 'total' | 'global_day' = 'day';
    if (caps.oneOffMaxUsd !== undefined && caps.oneOffMaxUsd < room) {
      room = caps.oneOffMaxUsd;
      limit = 'one_off';
    }
    if (caps.totalUsd !== undefined) {
      let total = 0;
      for (const r of store.listReservations(missionId)) {
        if (r.state === 'spent') total += r.spentUsd ?? r.reservedUsd;
        else if (r.state === 'held' && Date.parse(r.expiresAt) > nowMs) total += r.reservedUsd;
      }
      if (caps.totalUsd - total < room) {
        room = caps.totalUsd - total;
        limit = 'total';
      }
    }
    if (caps.globalDayUsd !== undefined) {
      const left = caps.globalDayUsd - used(store.spentToday(day));
      if (left < room) {
        room = left;
        limit = 'global_day';
      }
    }
    return { usd: Math.max(0, room), limit };
  }

  async reserve(input: ReserveInput): Promise<ReserveOutcome> {
    const caps = await this.#capsNow(input.missionId);
    const { store, audit } = this.#deps;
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
