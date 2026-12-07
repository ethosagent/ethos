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
import { hostTimeZone } from '../charter';
import type { MissionAudit } from '../tell/audit';
import { localDay } from '../tell/report-time';
import type { MissionBudget } from './budget';

/** How long a claim's budget hold lives (a self wake's hold lives this long past its `at`). */
const WAKE_HOLD_TTL_MS = 60 * 60 * 1000;

/** The charter's self-scheduling limits, as the queue needs them. */
export interface SelfScheduleLimits {
  /** `self_schedule.max_pending`. */
  maxPending: number;
  /** `stop.ends_on`, `YYYY-MM-DD`, read in `timezone` (else the host zone). */
  endsOn: string;
  /** `cadence.timezone`. */
  timezone?: string | undefined;
}

export interface WakeQueueDeps {
  store: Pick<MissionStoreNoUpdate, 'getMission' | 'listEvents' | 'getReservation'>;
  audit: Pick<MissionAudit, 'append'>;
  budget: Pick<MissionBudget, 'reserve' | 'release'>;
  /** The charter's trigger list now; null when the mission has no readable charter. */
  triggers: (missionId: string) => Promise<MissionWakeTrigger[] | null>;
  /** The charter's self-scheduling limits now; null when it has no `self_schedule` or no readable charter. */
  selfSchedule?: (missionId: string) => Promise<SelfScheduleLimits | null>;
  /** What one woken turn is expected to cost, reserved at claim (a self wake reserves it at enqueue). */
  estimateUsd: (missionId: string) => number;
  newId?: () => string;
  /** The clock `pending` and `claim` compare a wake's `at` with (default `Date.now`). */
  now?: () => number;
}

export type WakeRequest =
  | MissionWakeRequest
  | {
      missionId: string;
      source: 'cron';
      reason: string;
      eventRef?: string;
      /** Not before this instant (ISO); `pending` and `claim` hold the wake back until then. */
      at?: string;
    };

export interface PendingWake {
  wakeupId: string;
  source: 'cron' | 'event' | 'self';
  reason: string;
  eventRef: string | null;
  /** When it was queued. */
  at: string;
  /** The not-before instant, or null for a wake that is due at once. */
  notBefore: string | null;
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
  | { ok: false; code: 'already_settled' | 'not_found' | 'not_due' };

const WakeEventSchema = z.object({
  state: z.enum(['pending', 'fired', 'refused']),
  wakeupId: z.string(),
  source: z.enum(['cron', 'event', 'self']),
  reason: z.string(),
  eventRef: z.string().nullable(),
  notBefore: z.string().optional(),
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

/** True when a wake has no not-before instant or the clock has reached it. */
function isDue(notBefore: string | undefined, now: number): boolean {
  return notBefore === undefined || Date.parse(notBefore) <= now;
}

/** Whether the charter's flat trigger list (`flattenTriggers`) covers the event. */
function listedIn(listed: MissionWakeTrigger[], t: MissionWakeTrigger): boolean {
  const key = JSON.stringify(t);
  return listed.some((l) => JSON.stringify(l) === key);
}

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
 * - A `self` wake (`mission_schedule`) is held to the charter at enqueue and reserves its budget
 *   then, as `wake:<id>`; `claim` reserves under the same id, hits the duplicate-hold path and
 *   settles that hold, so a claimed self wake holds one reservation. `pending` and `claim` leave a
 *   wake before its `at` alone (`mission-self-wake.test.ts`). The count check, the hold and the
 *   event need the caller's write lock to be race free (`compose-missions-self-wake.test.ts`).
 * Limitations: the reservation and the `fired` event are two transactions; two live handles
 * claiming one wake concurrently can both record `fired` (the caller serializes under the write
 * lock, `compose-missions-wake.ts`); `enqueue` dedupes by scanning the mission's
 * events (the store has no query by event kind); no rate limit beyond the budget and the caller's
 * own (webhook `rateLimit`, watcher `maxFires`).
 */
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
    const eventRef = 'eventRef' in req ? (req.eventRef ?? null) : null;
    if (eventRef !== null) {
      const seen = this.#wakes(req.missionId).find(
        (x) => x.w.eventRef === eventRef && x.w.source === req.source,
      );
      if (seen) return { ok: true, wakeupId: seen.w.wakeupId, duplicate: true };
    }
    const wakeupId = (this.#d.newId ?? randomUUID)();
    const w: WakeEvent = {
      state: 'pending',
      wakeupId,
      source: req.source,
      reason: req.reason,
      eventRef,
      ...('at' in req && req.at !== undefined ? { notBefore: req.at } : {}),
    };
    if (req.source === 'self') return this.#enqueueSelf(req, w, actor);
    this.#d.audit.append({ missionId: req.missionId, kind: 'wakeup', actor, payload: w });
    return { ok: true, wakeupId, duplicate: false };
  }

  /**
   * A `self` wake: the charter's limits, then the budget hold `wake:<id>`, then the event. The
   * caller holds the mission write lock across all three (`createWakeRuntime`, compose-missions-wake.ts;
   * pinned by `compose-missions-self-wake.test.ts`, "two concurrent schedules"), so the count check
   * cannot be raced. `claim` finds the hold under the same id and settles it instead of reserving again.
   */
  async #enqueueSelf(
    req: Extract<MissionWakeRequest, { source: 'self' }>,
    w: WakeEvent,
    actor: MissionActor,
  ): Promise<MissionWakeEnqueueResult> {
    const limits = (await this.#d.selfSchedule?.(req.missionId)) ?? null;
    if (limits === null) return { ok: false, code: 'scheduling_not_enabled' };
    const at = new Date(req.at);
    const day = localDay(at, limits.timezone ?? hostTimeZone());
    if (day > limits.endsOn) return { ok: false, code: 'past_ends_on' };
    const waiting = (await this.pending(req.missionId, { includeNotDue: true })).filter(
      (p) => p.source === 'self',
    ).length;
    if (waiting >= limits.maxPending) return { ok: false, code: 'max_pending' };
    const holdId = `wake:${w.wakeupId}`;
    const now = (this.#d.now ?? Date.now)();
    const reserved = await this.#d.budget.reserve({
      id: holdId,
      missionId: req.missionId,
      actor,
      usd: this.#d.estimateUsd(req.missionId),
      ttlMs: Math.max(0, at.getTime() - now) + WAKE_HOLD_TTL_MS,
    });
    if (!reserved.ok) return { ok: false, code: 'budget_refused' };
    try {
      this.#d.audit.append({ missionId: req.missionId, kind: 'wakeup', actor, payload: w });
    } catch (err) {
      this.#d.budget.release(holdId, actor);
      throw err;
    }
    return { ok: true, wakeupId: w.wakeupId, duplicate: false };
  }

  /**
   * Wakes with no `fired` or `refused` event yet, oldest first. A wake with a not-before `at` is
   * left out until the clock passes it (`includeNotDue` lists it anyway, for the limit count).
   */
  async pending(missionId: string, opts: { includeNotDue?: boolean } = {}): Promise<PendingWake[]> {
    const all = this.#wakes(missionId);
    const settled = new Set(all.filter((x) => x.w.state !== 'pending').map((x) => x.w.wakeupId));
    const now = (this.#d.now ?? Date.now)();
    return all
      .filter((x) => x.w.state === 'pending' && !settled.has(x.w.wakeupId))
      .filter((x) => opts.includeNotDue === true || isDue(x.w.notBefore, now))
      .map((x) => ({
        wakeupId: x.w.wakeupId,
        source: x.w.source,
        reason: x.w.reason,
        eventRef: x.w.eventRef,
        at: x.at,
        notBefore: x.w.notBefore ?? null,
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
    if (!isDue(first.w.notBefore, (this.#d.now ?? Date.now)()))
      return { ok: false, code: 'not_due' };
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
