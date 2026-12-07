import { randomUUID } from 'node:crypto';
import type {
  MissionActor,
  MissionStoreNoUpdate,
  MissionWakeEnqueueResult,
  MissionWakePort,
  MissionWakeRequest,
  MissionWakeTrigger,
} from '@ethosagent/types';
import { z } from 'zod';
import type { MissionAudit } from '../tell/audit';
import type { MissionBudget } from './budget';

/**
 * The per-mission wake-up queue (plan missions D17, Task 4.6): cron, event and self-scheduled wakes
 * go through `enqueue` and become a turn only through `claim`.
 *
 * Storage: `wakeup` mission events (immutable, audited, redacted), not the `wakeups` table, which
 * has no state-transition writer and whose DDL is frozen by the p3-ddl golden. A wake is `pending`
 * from its first event until a later event with the same `wakeupId` says `fired` or `refused`;
 * `pending()` reads that. Every event carries the reason, so "why did it run at 14:00?" is
 * answered from the timeline.
 *
 * Guarantees, each with its enforcer:
 * - `enqueue` refuses an unknown or non-active mission and an event the charter does not list
 *   (`mission-wakeups.test.ts`, "refuses an unknown mission ...").
 * - The same `eventRef` is queued once (`mission-wakeups.test.ts`, "a repeated event_ref ...").
 * - `claim` reserves budget BEFORE it records `fired`; a refused reservation records `refused` and
 *   starts nothing (`mission-wakeups.test.ts`, "marks the wake refused ..."). The hold's id is
 *   `wake:<wakeupId>`, a primary key, so two handles claiming one wake cannot both reserve.
 * - A crash between the reservation and the `fired` event is repaired by the next `claim`: it hits
 *   the primary-key conflict on `wake:<wakeupId>`, finds the hold and records `fired` once
 *   (`mission-wakeups.test.ts`, "a crash after the reservation ..."). Any other reserve error
 *   propagates (same file, "an error that is not a duplicate hold ...").
 * Limitations: the reservation and the `fired` event are two transactions; two live handles
 * claiming one wake concurrently can both record `fired` (the caller serializes under the write
 * lock, `compose-missions-wake.ts`); `enqueue` dedupes by scanning the mission's
 * events; no rate limit beyond the budget and the caller's own (webhook `rateLimit`, watcher
 * `maxFires`).
 */
export const WAKE_HOLD_TTL_MS = 60 * 60 * 1000;

export interface WakeQueueDeps {
  store: Pick<MissionStoreNoUpdate, 'getMission' | 'listEvents' | 'getReservation'>;
  audit: Pick<MissionAudit, 'append'>;
  budget: Pick<MissionBudget, 'reserve'>;
  /** The charter's trigger list now; null when the mission has no readable charter. */
  triggers: (missionId: string) => Promise<MissionWakeTrigger[] | null>;
  /** What one woken turn is expected to cost, reserved at claim. */
  estimateUsd: (missionId: string) => number;
  newId?: () => string;
}

export type WakeRequest =
  | MissionWakeRequest
  | { missionId: string; source: 'cron' | 'self'; reason: string; eventRef?: string };

export interface PendingWake {
  wakeupId: string;
  source: 'cron' | 'event' | 'self';
  reason: string;
  eventRef: string | null;
  at: string;
}

/** One `wakeup` row as the owner reads it. */
export interface WakeSummary {
  wakeupId: string;
  state: 'pending' | 'fired' | 'refused';
  source: 'cron' | 'event' | 'self';
  reason: string;
  eventRef: string | null;
  /** The budget refusal code of a `refused` wake. */
  refusal?: string;
  /** When it was queued. */
  at: string;
}

export type WakeClaimResult =
  | { ok: true; wakeupId: string; reservationId: string; reason: string }
  | { ok: false; code: 'refused'; refusal: string }
  | { ok: false; code: 'already_settled' | 'not_found' };

const WakeEventSchema = z.object({
  state: z.enum(['pending', 'fired', 'refused']),
  wakeupId: z.string(),
  source: z.enum(['cron', 'event', 'self']),
  reason: z.string(),
  eventRef: z.string().nullable(),
  reservationId: z.string().optional(),
  refusal: z.string().optional(),
});
type WakeEvent = z.infer<typeof WakeEventSchema>;

/**
 * What `mission_reservations` raises when the hold id exists: the `mission_reservations_no_replace`
 * trigger (`mission-store/src/schema.ts`) aborts with this message before the primary key is
 * checked; the primary-key code is the fallback if the trigger is ever dropped.
 */
function isDuplicateHold(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  return (
    Reflect.get(err, 'code') === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
    Reflect.get(err, 'message') === 'mission reservation already exists'
  );
}

const sameTrigger = (a: MissionWakeTrigger, b: MissionWakeTrigger): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** Whether the charter's trigger list covers the event: a `github` trigger lists several events. */
function listedIn(listed: MissionWakeTrigger[], t: MissionWakeTrigger): boolean {
  return listed.some((l) => sameTrigger(l, t));
}

export class WakeQueue implements MissionWakePort {
  readonly #d: WakeQueueDeps;

  constructor(deps: WakeQueueDeps) {
    this.#d = deps;
  }

  #wakes(missionId: string): Array<{ eventId: string; at: string; w: WakeEvent }> {
    const out: Array<{ eventId: string; at: string; w: WakeEvent }> = [];
    for (const e of this.#d.store.listEvents(missionId)) {
      if (e.kind !== 'wakeup') continue;
      const w = WakeEventSchema.safeParse(JSON.parse(e.payloadJson));
      if (w.success) out.push({ eventId: e.id, at: e.at, w: w.data });
    }
    return out;
  }

  async enqueue(
    req: WakeRequest,
    actor: MissionActor = 'system',
  ): Promise<MissionWakeEnqueueResult> {
    const mission = this.#d.store.getMission(req.missionId);
    if (mission === null) return { ok: false, code: 'mission_not_found' };
    if (mission.state !== 'active') return { ok: false, code: 'mission_not_active' };
    if ('trigger' in req) {
      const listed = (await this.#d.triggers(req.missionId)) ?? [];
      if (!listedIn(listed, req.trigger)) return { ok: false, code: 'event_not_in_charter' };
    }
    const eventRef = req.eventRef ?? null;
    const all = this.#wakes(req.missionId);
    if (eventRef !== null) {
      const seen = all.find((x) => x.w.eventRef === eventRef && x.w.source === req.source);
      if (seen) return { ok: true, wakeupId: seen.w.wakeupId, duplicate: true };
    }
    const wakeupId = (this.#d.newId ?? randomUUID)();
    const w: WakeEvent = {
      state: 'pending',
      wakeupId,
      source: req.source,
      reason: req.reason,
      eventRef,
    };
    this.#d.audit.append({ missionId: req.missionId, kind: 'wakeup', actor, payload: w });
    return { ok: true, wakeupId, duplicate: false };
  }

  /** Wakes with no `fired` or `refused` event yet, oldest first. */
  async pending(missionId: string): Promise<Array<PendingWake & { wakeupId: string }>> {
    const all = this.#wakes(missionId);
    const settled = new Set(all.filter((x) => x.w.state !== 'pending').map((x) => x.w.wakeupId));
    return all
      .filter((x) => x.w.state === 'pending' && !settled.has(x.w.wakeupId))
      .map((x) => ({
        wakeupId: x.w.wakeupId,
        source: x.w.source,
        reason: x.w.reason,
        eventRef: x.w.eventRef,
        at: x.at,
      }));
  }

  /** One row per wake, its state taken from its latest event, newest first. */
  async recent(missionId: string): Promise<WakeSummary[]> {
    const byId = new Map<string, WakeSummary>();
    for (const x of this.#wakes(missionId)) {
      const was = byId.get(x.w.wakeupId);
      byId.set(x.w.wakeupId, {
        wakeupId: x.w.wakeupId,
        state: x.w.state,
        source: x.w.source,
        reason: x.w.reason,
        eventRef: x.w.eventRef,
        ...(x.w.refusal ? { refusal: x.w.refusal } : {}),
        at: was?.at ?? x.at,
      });
    }
    return [...byId.values()].reverse();
  }

  /** Reserves budget, then records the wake `fired` (or `refused` when the reservation fails). */
  async claim(
    missionId: string,
    wakeupId: string,
    actor: MissionActor = 'system',
  ): Promise<WakeClaimResult> {
    const mine = this.#wakes(missionId).filter((x) => x.w.wakeupId === wakeupId);
    const first = mine.find((x) => x.w.state === 'pending');
    if (!first) return { ok: false, code: 'not_found' };
    if (mine.some((x) => x.w.state !== 'pending')) return { ok: false, code: 'already_settled' };
    const holdId = `wake:${wakeupId}`;
    const base = {
      wakeupId,
      source: first.w.source,
      reason: first.w.reason,
      eventRef: first.w.eventRef,
    };
    const fired = (reservationId: string): WakeClaimResult => {
      this.#d.audit.append({
        missionId,
        kind: 'wakeup',
        actor,
        parentId: first.eventId,
        payload: { ...base, state: 'fired', reservationId },
      });
      return { ok: true, wakeupId, reservationId, reason: base.reason };
    };
    let reserved: Awaited<ReturnType<MissionBudget['reserve']>>;
    try {
      reserved = await this.#d.budget.reserve({
        id: holdId,
        missionId,
        actor,
        usd: this.#d.estimateUsd(missionId),
        ttlMs: WAKE_HOLD_TTL_MS,
      });
    } catch (err) {
      if (!isDuplicateHold(err)) throw err;
      // The hold exists but this wake has no fired/refused event: an earlier claim reserved and
      // died before it recorded `fired`. Record it now, once; the event re-read keeps a claim that
      // lost a race to a live handle from firing twice.
      const hold = this.#d.store.getReservation(holdId);
      const settledNow = this.#wakes(missionId).some(
        (x) => x.w.wakeupId === wakeupId && x.w.state !== 'pending',
      );
      if (hold === null || settledNow) return { ok: false, code: 'already_settled' };
      return fired(hold.id);
    }
    if (!reserved.ok) {
      this.#d.audit.append({
        missionId,
        kind: 'wakeup',
        actor,
        parentId: first.eventId,
        payload: { ...base, state: 'refused', refusal: reserved.code },
      });
      return { ok: false, code: 'refused', refusal: reserved.code };
    }
    return fired(reserved.reservation.id);
  }
}
