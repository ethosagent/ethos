import type {
  Constitution,
  Mission,
  MissionAction,
  MissionActor,
  MissionEvent,
  MissionLevel,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { isOwnerActor } from '../actor';
import type { MissionStateMachine } from '../state-machine';
import type { MissionAudit } from '../tell/audit';
import type { MissionDecisionService } from '../tell/questions';
import { yoloActive } from '../yolo-active';

/**
 * The circuit breaker (plan missions Task 3.3): repeated failure lowers autonomy (standard) or
 * pauses the failing action class (YOLO). Everything else keeps running.
 *
 * Guarantees and their enforcers:
 * - "Two failed deploys in 24 h demote a standard mission one level": `MissionCircuitBreaker.check`
 *   moves the level through `MissionStateMachine.transition` as actor `system` (the machine writes
 *   `level_changed`; it allows `system` to LOWER, never to raise), appends a `breaker` event and
 *   sends a report card through `deps.report`. Never below level 0. Pinned by `circuit-breaker.test.ts`.
 * - "YOLO pauses the class, sends an FYI, never asks": the trip appends `breaker`
 *   `{ class, paused: true }` and sends the FYI through `MissionDecisionService.ask`, which in a
 *   YOLO mission never waits. No level moves. A mission whose mode is `yolo` but where
 *   `missions.allowYolo` is off is treated as standard (`yoloActive`). Pinned by `circuit-breaker.test.ts`.
 * - "A paused class is refused at the gate": `createMissionGrantGate` calls `deps.paused`, bound to
 *   `isClassPaused`, and refuses `class_paused_by_breaker` with a `tool_blocked` event. `undo` and
 *   `rollback` are never paused (they are the way back). Pinned by `circuit-breaker.test.ts`.
 * - "Thresholds come from `charter.breaker`": `failed_deploys_24h` and `reverts_24h`; an omitted
 *   key, or a charter with no `breaker` block, uses `DEFAULT_FAILED_DEPLOYS` and `DEFAULT_REVERTS`.
 * - "Only the last 24 hours count; the same failures never trip twice": the window is `deps.now`
 *   minus 24 h; every trip records its `action_ids` and later checks skip them.
 * - "Only an owner un-pauses": `unpause` refuses a non-owner actor (`owner_required`); the owner
 *   choosing "Resume" on the breaker FYI (`MissionDecisionService.decide`, an owner-only override)
 *   un-pauses too, read by `pausedClasses`.
 * Limitations: failed deploys are `deploy` rows in state `failed` plus deploys that have a
 * `rollback` child (the canary's, or the owner's `rollback` tool); a deploy that is healthy but
 * wrong is not seen. A trip demotes then appends its event in two writes, so a crash between them
 * can demote one extra level on the next check. A paused class stays paused until an owner acts;
 * the 24 h window only decides what counts toward a trip.
 */

export const DEFAULT_FAILED_DEPLOYS = 2;
export const DEFAULT_REVERTS = 3;
export const BREAKER_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Classes the breaker never pauses: they are how an owner or the canary gets back. */
const NEVER_PAUSED: readonly string[] = ['undo', 'rollback'];

const CLASS_LABEL: Readonly<Record<string, string>> = {
  deploy: 'Deploying',
  pr_merge: 'Merging',
  git_merge: 'Merging',
  pr_open: 'Opening pull requests',
  git_push: 'Pushing code',
};
const labelOf = (cls: string): string => CLASS_LABEL[cls] ?? cls;

type Trigger = 'failed_deploys_24h' | 'reverts_24h';

interface Trip {
  trigger: Trigger;
  count: number;
  threshold: number;
  ids: string[];
  /** The class to pause under YOLO; `null` when the trip names none (reverts of undo rows only). */
  cls: string | null;
}

export type BreakerOutcome =
  | { tripped: false }
  | { tripped: true; mode: 'standard'; demotedTo: MissionLevel | null }
  | { tripped: true; mode: 'yolo'; pausedClass?: string };

export interface CircuitBreakerDeps {
  store: Pick<MissionStoreNoUpdate, 'getMission' | 'listActions' | 'listEvents'>;
  machine: Pick<MissionStateMachine, 'transition'>;
  audit: Pick<MissionAudit, 'append'>;
  questions: Pick<MissionDecisionService, 'ask'>;
  constitution: () => Promise<Constitution>;
  /** The mission's charter thresholds; `null` or no `breaker` block uses the defaults. */
  charter: (missionId: string) => Promise<{
    breaker?: { failed_deploys_24h?: number | undefined; reverts_24h?: number | undefined };
  } | null>;
  /** The report card for a standard-mode demotion. Best effort: a throw never undoes the trip. */
  report?: (mission: Mission, text: string) => Promise<void>;
  now?: () => number;
}

const parse = (e: MissionEvent): Record<string, unknown> => {
  try {
    const p: unknown = JSON.parse(e.payloadJson);
    return p !== null && typeof p === 'object' ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/**
 * The classes a mission has paused, with the failure count that paused each, from its events
 * (oldest first). A `breaker` event with `{ class, paused }` sets or clears it; an owner's
 * "Resume" (option 1) on a breaker FYI (`key: "breaker:<class>:..."`) clears it unless a newer
 * trip has paused the class since. Pure.
 */
export function pausedClasses(events: readonly MissionEvent[]): Map<string, number> {
  const paused = new Map<string, number>();
  const fyiClass = new Map<string, string>();
  for (const e of events) {
    const p = parse(e);
    if (e.kind === 'breaker' && typeof p.class === 'string' && typeof p.paused === 'boolean') {
      if (p.paused) {
        paused.set(p.class, typeof p.count === 'number' ? p.count : 0);
        for (const [id, cls] of fyiClass) if (cls === p.class) fyiClass.delete(id);
      } else {
        paused.delete(p.class);
      }
    } else if (e.kind === 'fyi' && typeof p.key === 'string' && p.key.startsWith('breaker:')) {
      const cls = p.key.split(':')[1];
      if (cls !== undefined) fyiClass.set(e.id, cls);
    } else if (
      e.kind === 'decision' &&
      p.code === 'override' &&
      p.option === 1 &&
      e.parentId !== null
    ) {
      const cls = fyiClass.get(e.parentId);
      if (cls !== undefined) paused.delete(cls);
    }
  }
  return paused;
}

/** Is `cls` paused for the mission? The grant gate's `paused` dependency. */
export function isClassPaused(
  store: Pick<MissionStoreNoUpdate, 'listEvents'>,
  missionId: string,
  cls: string,
): boolean {
  return pausedClasses(store.listEvents(missionId)).has(cls);
}

/** The status input for the newest paused class (`renderMissionStatus`'s `breaker`), or `undefined`. */
export function breakerStatusOf(
  events: readonly MissionEvent[],
): { actionClass: string; failures: number } | undefined {
  const last = [...pausedClasses(events)].at(-1);
  return last === undefined ? undefined : { actionClass: labelOf(last[0]), failures: last[1] };
}

const ids = (a: readonly MissionAction[]): string[] => a.map((x) => x.id);

export class MissionCircuitBreaker {
  readonly #d: CircuitBreakerDeps;

  constructor(deps: CircuitBreakerDeps) {
    this.#d = deps;
  }

  /** Reads the ledger and trips the breaker when a threshold is met. Safe to call every tick. */
  async check(missionId: string): Promise<BreakerOutcome> {
    const { store } = this.#d;
    const mission = store.getMission(missionId);
    if (mission === null || mission.state !== 'active') return { tripped: false };
    const charter = await this.#d.charter(missionId);
    const yolo = yoloActive(mission.mode, await this.#d.constitution());
    const events = store.listEvents(missionId);
    const paused = pausedClasses(events);
    const counted = new Set<string>();
    for (const e of events) {
      const list = e.kind === 'breaker' ? parse(e).action_ids : undefined;
      if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') counted.add(id);
    }
    const trips = this.#trips(missionId, charter, counted, yolo ? paused : new Map());
    if (trips.length === 0) return { tripped: false };
    return yolo ? this.#pause(mission, trips) : this.#demote(mission, trips);
  }

  #trips(
    missionId: string,
    charter: Awaited<ReturnType<CircuitBreakerDeps['charter']>>,
    counted: Set<string>,
    paused: Map<string, number>,
  ): Trip[] {
    const since = (this.#d.now?.() ?? Date.now()) - BREAKER_WINDOW_MS;
    const all = this.#d.store.listActions(missionId);
    const inWindow = (a: MissionAction): boolean =>
      Date.parse(a.finishedAt ?? a.createdAt) > since && !counted.has(a.id);
    const out: Trip[] = [];

    const rolled = new Set(
      all
        .filter((a) => a.actionClass === 'rollback' && a.parentActionId !== null)
        .map((a) => a.parentActionId),
    );
    const failed = all.filter(
      (a) =>
        a.actionClass === 'deploy' && (a.state === 'failed' || rolled.has(a.id)) && inWindow(a),
    );
    const deployMax = charter?.breaker?.failed_deploys_24h ?? DEFAULT_FAILED_DEPLOYS;
    if (failed.length >= deployMax && !paused.has('deploy')) {
      const children = all.filter(
        (a) =>
          a.parentActionId !== null &&
          failed.some((f) => f.id === a.parentActionId) &&
          a.actionClass === 'rollback',
      );
      const used = [...ids(failed), ...ids(children)];
      out.push({
        trigger: 'failed_deploys_24h',
        count: failed.length,
        threshold: deployMax,
        ids: used,
        cls: 'deploy',
      });
      for (const id of used) counted.add(id);
    }

    const reverts = all.filter(
      (a) =>
        (a.actionClass === 'undo' || a.actionClass === 'rollback') &&
        a.state === 'done' &&
        inWindow(a),
    );
    const revertMax = charter?.breaker?.reverts_24h ?? DEFAULT_REVERTS;
    if (reverts.length >= revertMax) {
      const byClass = new Map<string, number>();
      for (const r of reverts) {
        const parent = all.find((a) => a.id === r.parentActionId);
        const cls = r.actionClass === 'rollback' ? 'deploy' : parent?.actionClass;
        if (cls !== undefined && !NEVER_PAUSED.includes(cls))
          byClass.set(cls, (byClass.get(cls) ?? 0) + 1);
      }
      const top = [...byClass].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      if (top === null || !paused.has(top)) {
        out.push({
          trigger: 'reverts_24h',
          count: reverts.length,
          threshold: revertMax,
          ids: ids(reverts),
          cls: top,
        });
      }
    }
    return out;
  }

  async #demote(mission: Mission, trips: Trip[]): Promise<BreakerOutcome> {
    const { machine, audit } = this.#d;
    const from = mission.level;
    const to = from > 0 ? ((from - 1) as MissionLevel) : null;
    if (to !== null) {
      machine.transition(mission.id, { level: to }, 'system', { breaker: trips[0]?.trigger });
    }
    for (const t of trips) {
      audit.append({
        missionId: mission.id,
        kind: 'breaker',
        actor: 'system',
        payload: {
          trigger: t.trigger,
          count: t.count,
          threshold: t.threshold,
          action_ids: t.ids,
          mode: 'standard',
          demoted: to !== null,
          from,
          to: to ?? from,
        },
      });
    }
    const first = trips[0];
    if (first !== undefined && this.#d.report !== undefined) {
      const what =
        first.trigger === 'failed_deploys_24h' ? 'Deploying failed' : 'Changes were undone';
      const text =
        to === null
          ? `${what} ${first.count} times in the last 24 hours. ${mission.title} is already at its lowest level.`
          : `${what} ${first.count} times in the last 24 hours, so ${mission.title} moved down one step, to level ${to}. Promote it when you want it back.`;
      try {
        await this.#d.report(mission, text);
      } catch {
        // Best effort: the demotion and its events are stored.
      }
    }
    return { tripped: true, mode: 'standard', demotedTo: to };
  }

  async #pause(mission: Mission, trips: Trip[]): Promise<BreakerOutcome> {
    const { audit, questions } = this.#d;
    let pausedClass: string | undefined;
    for (const t of trips) {
      if (t.cls === null) {
        audit.append({
          missionId: mission.id,
          kind: 'breaker',
          actor: 'system',
          payload: {
            trigger: t.trigger,
            count: t.count,
            threshold: t.threshold,
            action_ids: t.ids,
            mode: 'yolo',
          },
        });
        continue;
      }
      audit.append({
        missionId: mission.id,
        kind: 'breaker',
        actor: 'system',
        payload: {
          trigger: t.trigger,
          class: t.cls,
          paused: true,
          count: t.count,
          threshold: t.threshold,
          action_ids: t.ids,
          mode: 'yolo',
        },
      });
      pausedClass ??= t.cls;
      // The FYI never asks: under YOLO `ask` records the default ("Keep paused") and sends a card.
      await questions.ask({
        missionId: mission.id,
        text: `${labelOf(t.cls)} is paused after ${t.count} failures. Everything else continues.`,
        options: [{ label: 'Keep paused' }, { label: `Resume ${labelOf(t.cls).toLowerCase()}` }],
        recommended: 0,
        key: `breaker:${t.cls}:${t.trigger}:${t.ids[0] ?? ''}`,
      });
    }
    return { tripped: true, mode: 'yolo', ...(pausedClass !== undefined ? { pausedClass } : {}) };
  }

  /** An owner lifts a pause. Only an owner actor; `not_paused` when the class is not paused. */
  async unpause(
    missionId: string,
    cls: string,
    actor: MissionActor,
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    if (!isOwnerActor({ id: actor })) return { ok: false, code: 'owner_required' };
    if (!isClassPaused(this.#d.store, missionId, cls)) return { ok: false, code: 'not_paused' };
    this.#d.audit.append({
      missionId,
      kind: 'breaker',
      actor,
      payload: { class: cls, paused: false },
    });
    return { ok: true };
  }
}
