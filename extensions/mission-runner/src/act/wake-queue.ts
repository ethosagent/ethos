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

/**
 * How far ahead a self wake's `at` may be. Its budget hold lives until `at` plus an hour, so the
 * horizon bounds how long a hold is parked. Enforced by `WakeQueue.#enqueueSelf`
 * (`mission-self-wake-bounds.test.ts`, "refuses an `at` more than 7 days ahead") and, first, by
 * `mission_schedule` (its own copy of this number, extensions/tools-missions/src/schedule.ts).
 */
export const MAX_SELF_WAKE_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

/** A full ISO 8601 date-time with seconds and an offset or `Z`. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** Control, format (bidi marks, zero-width), line and paragraph separators: runs become one space. */
const UNSAFE_REASON_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/** A stored reason is cut to this many characters (code points), whatever the source sent. */
export const MAX_WAKE_REASON_CHARS = 500;

/** Event wakes a mission may have pending at once; one more is refused `too_many_pending`. */
export const MAX_PENDING_EVENT_WAKES = 20;

/**
 * A wake reason as the queue stores it: one line, no control or format characters, at most
 * `MAX_WAKE_REASON_CHARS` characters (never half a surrogate pair). Pinned by
 * `mission-self-wake-bounds.test.ts`, "caps a 5000 character reason ..." and "does not cut a
 * character in half ...".
 */
export function cleanReason(reason: string): string {
  const one = reason.replace(UNSAFE_REASON_CHARS, ' ').trim();
  return one.length <= MAX_WAKE_REASON_CHARS
    ? one
    : Array.from(one).slice(0, MAX_WAKE_REASON_CHARS).join('').trim();
}

/** How many `wake:<id>:<n>` holds a claim tries before it gives up (each expired one burns an id). */
const MAX_HOLD_TRIES = 20;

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
  store: Pick<
    MissionStoreNoUpdate,
    'getMission' | 'listEvents' | 'getReservation' | 'findEventByRef'
  >;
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

/** The `mission_events.ref_id` a pending wake is looked up by: its source and event ref. */
const dedupeRef = (source: string, eventRef: string): string => `${source}:${eventRef}`;

/** The event ref columns of a wake's first (`pending`) event; none without an event ref. */
const refOf = (w: WakeEvent): { refStore?: 'missions'; refId?: string } =>
  w.eventRef === null ? {} : { refStore: 'missions', refId: dedupeRef(w.source, w.eventRef) };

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
 *   settles that hold, so a claimed self wake holds one reservation, but only a hold that is still
 *   `held` and unexpired: a dead one is skipped and `claim` reserves under `wake:<id>:<n>`, which can
 *   be refused (`mission-self-wake-bounds.test.ts`, "an expired hold is not reused"). `at` is a full
 *   ISO instant, in the future, at most `MAX_SELF_WAKE_AHEAD_MS` ahead, and a reason is stored
 *   without control or format characters (same file). `pending` and `claim` leave a
 *   wake before its `at` alone (`mission-self-wake.test.ts`). The count check, the hold and the
 *   event need the caller's write lock to be race free (`compose-missions-self-wake.test.ts`).
 * - An event wake past `MAX_PENDING_EVENT_WAKES` pending is refused `too_many_pending`, and a stored
 *   reason is cut at `MAX_WAKE_REASON_CHARS` (`mission-self-wake-bounds.test.ts`, "refuses an event
 *   wake past ...", "caps a 5000 character reason ...").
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
      // MSN-006: one indexed lookup by the wake's ref (`dedupeRef`), not a scan of every event.
      // Pinned by `mission-wakeups.test.ts`, "a replayed event ref answers the first wake ...".
      const seen = this.#d.store.findEventByRef(
        req.missionId,
        'wakeup',
        dedupeRef(req.source, eventRef),
      );
      const w = seen === null ? null : WakeEventSchema.safeParse(JSON.parse(seen.payloadJson));
      if (w?.success) return { ok: true, wakeupId: w.data.wakeupId, duplicate: true };
    }
    if (req.source === 'event') {
      const waiting = (await this.pending(req.missionId, { includeNotDue: true })).filter(
        (x) => x.source === 'event',
      ).length;
      if (waiting >= MAX_PENDING_EVENT_WAKES) return { ok: false, code: 'too_many_pending' };
    }
    const wakeupId = (this.#d.newId ?? randomUUID)();
    const w: WakeEvent = {
      state: 'pending',
      wakeupId,
      source: req.source,
      reason: cleanReason(req.reason),
      eventRef,
      ...('at' in req && req.at !== undefined ? { notBefore: req.at } : {}),
    };
    if (req.source === 'self') return this.#enqueueSelf(req, w, actor);
    this.#d.audit.append({
      missionId: req.missionId,
      kind: 'wakeup',
      actor,
      payload: w,
      ...refOf(w),
    });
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
    if (!ISO_INSTANT.test(req.at) || Number.isNaN(Date.parse(req.at))) {
      return { ok: false, code: 'bad_at' };
    }
    const at = new Date(req.at);
    const now = (this.#d.now ?? Date.now)();
    if (at.getTime() <= now) return { ok: false, code: 'at_in_past' };
    if (at.getTime() > now + MAX_SELF_WAKE_AHEAD_MS) return { ok: false, code: 'at_too_far' };
    const day = localDay(at, limits.timezone ?? hostTimeZone());
    if (day > limits.endsOn) return { ok: false, code: 'past_ends_on' };
    const waiting = (await this.pending(req.missionId, { includeNotDue: true })).filter(
      (p) => p.source === 'self',
    ).length;
    if (waiting >= limits.maxPending) return { ok: false, code: 'max_pending' };
    const holdId = `wake:${w.wakeupId}`;
    const reserved = await this.#d.budget.reserve({
      id: holdId,
      missionId: req.missionId,
      actor,
      usd: this.#d.estimateUsd(req.missionId),
      ttlMs: Math.max(0, at.getTime() - now) + WAKE_HOLD_TTL_MS,
    });
    if (!reserved.ok) return { ok: false, code: 'budget_refused' };
    try {
      this.#d.audit.append({
        missionId: req.missionId,
        kind: 'wakeup',
        actor,
        payload: w,
        ...refOf(w),
      });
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
    const refused = (refusal: string): WakeClaimResult => {
      this.#d.audit.append({
        missionId,
        kind: 'wakeup',
        actor,
        parentId: first.eventId,
        payload: { ...base, state: 'refused', refusal },
      });
      return { ok: false, code: 'refused', refusal };
    };
    // `wake:<id>` first, then `wake:<id>:1`, `:2` ...: a hold row is never replaced, so a hold that
    // expired or was released leaves its id burned and the claim reserves under the next one.
    for (let n = 0; n < MAX_HOLD_TRIES; n++) {
      const id = n === 0 ? holdId : `${holdId}:${n}`;
      let reserved: Awaited<ReturnType<MissionBudget['reserve']>>;
      try {
        reserved = await this.#d.budget.reserve({
          id,
          missionId,
          actor,
          usd: this.#d.estimateUsd(missionId),
          ttlMs: WAKE_HOLD_TTL_MS,
        });
      } catch (err) {
        if (!isDuplicateHold(err)) throw err;
        // The hold exists. A live one (held, not expired) means an earlier claim, or the self wake's
        // own booking, reserved it: record `fired` against it once; the event re-read keeps a claim
        // that lost a race to a live handle from firing twice. A dead one (expired, released, spent)
        // proves nothing, so the loop reserves afresh under the next id.
        if (
          this.#wakes(missionId).some((x) => x.w.wakeupId === wakeupId && x.w.state !== 'pending')
        )
          return { ok: false, code: 'already_settled' };
        const hold = this.#d.store.getReservation(id);
        if (hold?.state === 'held' && Date.parse(hold.expiresAt) > (this.#d.now ?? Date.now)()) {
          return fired(hold.id);
        }
        continue;
      }
      return reserved.ok ? fired(reserved.reservation.id) : refused(reserved.code);
    }
    return refused('hold_unavailable');
  }

  /**
   * Records a due wake `refused` with `code` and frees a self wake's booking hold (`wake:<id>`), for a
   * caller whose own re-check failed after `pending` and before `claim` (the drain,
   * packages/wiring/src/compose-missions-wake-drain.ts). Null when the wake is not pending.
   */
  refuse(
    missionId: string,
    wakeupId: string,
    code: string,
    actor: MissionActor = 'system',
  ): WakeClaimResult | null {
    const mine = this.#wakes(missionId).filter((x) => x.w.wakeupId === wakeupId);
    const first = mine.find((x) => x.w.state === 'pending');
    if (!first || mine.some((x) => x.w.state !== 'pending')) return null;
    this.#d.audit.append({
      missionId,
      kind: 'wakeup',
      actor,
      parentId: first.eventId,
      payload: {
        wakeupId,
        source: first.w.source,
        reason: first.w.reason,
        eventRef: first.w.eventRef,
        state: 'refused',
        refusal: code,
      },
    });
    this.#d.budget.release(`wake:${wakeupId}`, actor);
    return { ok: false, code: 'refused', refusal: code };
  }
}
