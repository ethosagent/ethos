import {
  type MissionAudit,
  type MissionCharterService,
  WakeQueue,
  type WakeSummary,
} from '@ethosagent/mission-runner';
import type {
  MissionActor,
  MissionStoreNoUpdate,
  MissionWakeEnqueueResult,
  MissionWakeRequest,
  MissionWakeTrigger,
} from '@ethosagent/types';
import type { ActParts } from './compose-missions-act';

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

export interface WakeRuntime {
  /** Under the mission write lock; `null` when the lock stayed busy. `mission_not_found` while missions are off. */
  enqueue(req: MissionWakeRequest, actor: MissionActor): Promise<MissionWakeEnqueueResult | null>;
  /** The wake-ups a mission has seen, newest first (reads only; empty while missions are off). */
  recent(missionId: string): Promise<WakeSummary[]>;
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
  };
}
