import { randomUUID } from 'node:crypto';
import type {
  MissionBudgetCaps,
  MissionBudgetRefusalCode,
  MissionLedgerStore,
  MissionReservation,
} from '@ethosagent/types';

/**
 * Mission spend reservations. Guarantee: on one host, reserved + spent dollars never exceed the
 * mission's `grant.spend.usd_per_day` / `usd_total` / `one_off_max_usd` nor the constitution's
 * `missions.maxUsdPerDay` across ALL missions, even with two processes reserving at once.
 * Enforcer: `MissionBudget.reserve` -> `SQLiteMissionStore.reserveBudget`, which checks and inserts
 * inside one `BEGIN IMMEDIATE`; a hold counts while unexpired and its `pid:N` holder is alive.
 * Pinned by `extensions/mission-store/src/__tests__/reservations.test.ts` (two handles on one file,
 * dead and expired holders) and `__tests__/mission-reservations.test.ts`.
 * Limitation: one `missions.db` per host, so the ceilings are NOT enforced across hosts. The
 * progress-weighted allocation (D18) is Task 5.1; this is ceilings only.
 */

export interface BudgetDeps {
  store: MissionLedgerStore;
  /** The mission's caps now: its grant spend (absent = 0) and the constitution's ceiling. Read before the reservation transaction. */
  caps: (missionId: string) => Promise<MissionBudgetCaps>;
  now?: () => number;
  newId?: () => string;
}

export interface ReserveInput {
  missionId: string;
  /** `YYYY-MM-DD`, the day the spend counts against. */
  day: string;
  usd: number;
  /** `pid:<n>` for a live-process hold; a hold whose process died stops counting. */
  holder: string;
  ttlMs: number;
}

export type ReserveOutcome =
  | { ok: true; reservation: MissionReservation }
  | { ok: false; code: MissionBudgetRefusalCode; capUsd: number; usedUsd: number };

export class MissionBudget {
  readonly #deps: BudgetDeps;

  constructor(deps: BudgetDeps) {
    this.#deps = deps;
  }

  async reserve(input: ReserveInput): Promise<ReserveOutcome> {
    const caps = await this.#deps.caps(input.missionId);
    const now = this.#deps.now ?? Date.now;
    return this.#deps.store.reserveBudget({
      id: (this.#deps.newId ?? randomUUID)(),
      missionId: input.missionId,
      day: input.day,
      reservedUsd: input.usd,
      holder: input.holder,
      expiresAt: new Date(now() + input.ttlMs).toISOString(),
      caps,
    });
  }

  /** Records what was actually spent (may exceed the hold: the spend happened). Null when the hold is not `held`. */
  settle(reservationId: string, spentUsd: number): MissionReservation | null {
    return this.#deps.store.settleReservation(reservationId, spentUsd);
  }

  /** Frees a hold that was not used. Null when it is not `held`. */
  release(reservationId: string): MissionReservation | null {
    return this.#deps.store.releaseReservation(reservationId);
  }
}
