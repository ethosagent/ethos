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
 * Limitations: one `missions.db` per host, so nothing is enforced across hosts; the budget day is the UTC
 * date of the store's clock, not the mission's timezone; the progress-weighted allocation (D18) is
 * Task 5.1. Only this file names `reserveBudget`, `settleReservation` and `releaseReservation`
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

export class MissionBudget {
  readonly #deps: BudgetDeps;

  constructor(deps: BudgetDeps) {
    this.#deps = deps;
  }

  async reserve(input: ReserveInput): Promise<ReserveOutcome> {
    const caps = await this.#deps.caps(input.missionId);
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
