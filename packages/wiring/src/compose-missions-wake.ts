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
import { createWakeDrain, type WakeTurnPort } from './compose-missions-wake-drain';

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

export interface WakeRuntime {
  /** Under the mission write lock; `null` when the lock stayed busy. `mission_not_found` while missions are off. */
  enqueue(req: MissionWakeRequest, actor: MissionActor): Promise<MissionWakeEnqueueResult | null>;
  /** The wake-ups a mission has seen, newest first (reads only; empty while missions are off). */
  recent(missionId: string): Promise<WakeSummary[]>;
  /**
   * The drain's claim half (`createWakeDrain`): claims the due wakes of every active mission and
   * returns the function that runs their turns. The CALLER holds the write lock (the mission tick,
   * compose-missions.ts) for the claim and calls the returned function after releasing it. Claims
   * nothing, and returns a no-op, when no turn port is wired.
   */
  claimDue(): Promise<() => Promise<void>>;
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
      if (d.turn === undefined) return async () => {};
      return createWakeDrain({
        view: () => d.built().view,
        queue,
        turn: d.turn,
        signal: d.signal,
        warn: d.warn,
      }).claimDue();
    },
  };
}
