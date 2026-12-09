import {
  type MissionAudit,
  type MissionCharterService,
  WakeQueue,
  type WakeSummary,
} from '@ethosagent/mission-runner';
import type { MissionSchedulePort } from '@ethosagent/tools-missions';
import type {
  MissionActor,
  MissionStoreNoUpdate,
  MissionWakeEnqueueResult,
  MissionWakeRequest,
  MissionWakeTrigger,
} from '@ethosagent/types';
import type { ActParts } from './compose-missions-act';
import {
  createWakeDrain,
  type WakeSettlement,
  type WakeTurnPort,
} from './compose-missions-wake-drain';

/**
 * The charter's `triggers` as the flat list `WakeQueue.enqueue` checks an event against: a `github`
 * trigger lists several events, `git` lists kinds, `watch` names its url. Pure; pinned by
 * `__tests__/trigger-local.test.ts`, "refused for an event kind the charter does not list".
 */
export function flattenTriggers(
  triggers: ReadonlyArray<
    { github: { hook: string; events: string[] } } | { git: string[] } | { watch: { url: string } }
  >,
): MissionWakeTrigger[] {
  const out: MissionWakeTrigger[] = [];
  for (const t of triggers) {
    if ('github' in t) {
      for (const event of t.github.events) out.push({ kind: 'github', hook: t.github.hook, event });
    } else if ('git' in t) {
      for (const event of t.git) out.push({ kind: 'git', event });
    } else out.push({ kind: 'watch', url: t.watch.url });
  }
  return out;
}

/**
 * `mission_schedule`'s port over `WakeRuntime.enqueue`: one `self` request, so the count check, the
 * budget hold and the event all run inside the runtime's write lock (`createWakeRuntime`). A busy
 * lock reads as `busy`. Pinned by `__tests__/compose-missions-self-wake.test.ts`.
 */
export function scheduleOverWake(enqueue: WakeRuntime['enqueue']): MissionSchedulePort {
  return {
    async schedule({ missionId, actor, at, reason }) {
      const r = await enqueue({ missionId, source: 'self', reason, at }, actor);
      if (r === null) return { ok: false, code: 'busy' };
      return r.ok ? { ok: true, wakeupId: r.wakeupId } : { ok: false, code: r.code };
    },
  };
}

/**
 * The drain's `settle`: books a woken turn's spend against its hold under the mission write lock,
 * so the daily cap counts what the turn spent and not the hold that expires an hour after the
 * claim. A failed or aborted turn (`atLeastReserved`) settles at no less than the reserved amount;
 * the hold is never released, because the money may be gone. Pinned by
 * `__tests__/compose-missions-wake-drain.test.ts`, "settles a woken turn's spend ...". Limitation:
 * a write lock that stays busy for the whole wait leaves the hold to expire, with a warning.
 */
export function createWakeSettler(d: {
  built(): { view: MissionStoreNoUpdate; audit: MissionAudit; act: Pick<ActParts, 'budget'> };
  withLock<T>(fn: () => Promise<T>): Promise<{ held: true; value: T } | { held: false }>;
  warn(message: string): void;
}): (s: WakeSettlement) => Promise<void> {
  return async (s) => {
    const done = await d.withLock(async () => {
      const b = d.built();
      const hold = b.view.getReservation(s.reservationId);
      const usd = s.atLeastReserved && hold ? Math.max(s.spentUsd, hold.reservedUsd) : s.spentUsd;
      b.act.budget.settle(s.reservationId, usd, 'system');
      if (s.note) {
        b.audit.append({
          missionId: s.missionId,
          kind: 'fyi',
          actor: 'system',
          payload: { code: s.note.code, title: s.note.title, reservationId: s.reservationId },
        });
      }
    });
    if (!done.held) {
      d.warn(`mission ${s.missionId}: wake hold ${s.reservationId} not settled: write lock busy`);
    }
  };
}

export interface WakeRuntime {
  /** Under the mission write lock; `null` when the lock stayed busy. `mission_not_found` while missions are off. */
  enqueue(req: MissionWakeRequest, actor: MissionActor): Promise<MissionWakeEnqueueResult | null>;
  /** The wake-ups a mission has seen, newest first (reads only; empty while missions are off). */
  recent(missionId: string): Promise<WakeSummary[]>;
  /**
   * The drain's claim half (`createWakeDrain`): claims the due wakes of every active mission, up to
   * the free woken-turn slots, and returns `start`, which launches their turns detached. The CALLER
   * holds the write lock (the mission tick, compose-missions-tick.ts) for the claim and calls `start`
   * after releasing it. Claims nothing, and returns a no-op, when no turn port is wired.
   */
  claimDue(): Promise<() => void>;
}

export interface WakeRuntimeDeps {
  built(): {
    view: MissionStoreNoUpdate;
    audit: MissionAudit;
    charters: MissionCharterService;
    act: Pick<ActParts, 'budget'>;
  };
  inert(): Promise<boolean>;
  guarded<T>(fn: () => Promise<T>): Promise<T>;
  withLock<T>(fn: () => Promise<T>): Promise<{ held: true; value: T } | { held: false }>;
  estimateUsd: (missionId: string) => number;
  /** Runs a woken turn (`createMissionWakeTurn`); absent, `claimDue` claims nothing. */
  turn?: WakeTurnPort | undefined;
  /** Registers a detached woken turn so `dispose` waits for it before it closes the store. */
  track?(turn: Promise<void>): void;
  /** Aborts on runtime disposal. */
  signal: AbortSignal;
  warn(message: string): void;
}

export function createWakeRuntime(d: WakeRuntimeDeps): WakeRuntime {
  const queue = () => {
    const b = d.built();
    return new WakeQueue({
      store: b.view,
      audit: b.audit,
      budget: b.act.budget,
      triggers: async (id) => {
        const c = await b.charters.load(id);
        return c ? flattenTriggers(c.triggers ?? []) : null;
      },
      selfSchedule: async (id) => {
        const c = await b.charters.load(id);
        if (!c?.self_schedule) return null;
        return {
          maxPending: c.self_schedule.max_pending,
          endsOn: c.stop.ends_on,
          timezone: c.cadence?.timezone,
        };
      },
      estimateUsd: d.estimateUsd,
    });
  };
  // One drain per runtime: its running count is the process-wide cap on woken turns.
  const drain =
    d.turn === undefined
      ? undefined
      : createWakeDrain({
          view: () => d.built().view,
          queue,
          turn: d.turn,
          settle: createWakeSettler(d),
          ...(d.track ? { track: d.track } : {}),
          signal: d.signal,
          warn: d.warn,
        });
  return {
    enqueue: (req, actor) =>
      d.guarded(async () => {
        if (await d.inert()) return { ok: false, code: 'mission_not_found' } as const;
        const done = await d.withLock(async () => queue().enqueue(req, actor));
        return done.held ? done.value : null;
      }),
    recent: (missionId) =>
      d.guarded(async () => {
        if (await d.inert()) return [];
        return (await queue().recent(missionId)).slice(0, 20);
      }),
    claimDue: async () => {
      if (drain === undefined) return () => {};
      return drain.claimDue();
    },
  };
}
