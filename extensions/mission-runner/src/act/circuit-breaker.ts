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
 *   sends a report card through `deps.report`. Never below level 0. The transition and the `breaker`
 *   appends run in one `deps.atomic` transaction, so a failed append leaves the level as it was
 *   (`circuit-breaker-resume.test.ts`, "a failed append leaves the level unchanged").
 *   Pinned by `circuit-breaker.test.ts`.
 * - "The breaker demotes at most ONE level below the charter level until an owner acts":
 *   `#demote` refuses to lower a row already under `charter.level`; the trip is still recorded
 *   (`demoted: false`, `capped: true`) and reported. An owner promote (`moveMissionLevel`, which
 *   only raises a row that is exactly one under its charter) or a charter save puts the row back
 *   at the charter level. Pinned by `circuit-breaker-resume.test.ts`, "a second trip below
 *   charter-1 does not demote again".
 * - "YOLO pauses the class, sends an FYI, never asks": the trip appends `breaker`
 *   `{ class, paused: true }` and sends the FYI through `MissionDecisionService.ask`, which in a
 *   YOLO mission never waits. No level moves. A mission whose mode is `yolo` but where
 *   `missions.allowYolo` is off is treated as standard (`yoloActive`). Pinned by `circuit-breaker.test.ts`.
 * - "A paused class is refused at the gate": `createMissionGrantGate` calls `deps.paused`, bound to
 *   `isClassPaused`, and refuses `class_paused_by_breaker` with a `tool_blocked` event. `undo` and
 *   `rollback` are never paused (they are the way back). The ACP gate (`createMissionAcpGate`)
 *   passes the same `paused` to `decideMissionCall`. Pinned by `circuit-breaker.test.ts` and
 *   `mission-acp-gate-order.test.ts`.
 * - "Thresholds come from `charter.breaker`": `failed_deploys_24h` and `reverts_24h`; an omitted
 *   key, or a charter with no `breaker` block, uses `DEFAULT_FAILED_DEPLOYS` and `DEFAULT_REVERTS`.
 * - "Only the last 24 hours count; the same failures never trip twice": the window is `deps.now`
 *   minus 24 h; every trip records its `action_ids` and later checks skip them.
 * - "Only an owner un-pauses": `unpauseClass` refuses a non-owner actor (`owner_required`); the owner
 *   choosing "Resume" on the breaker FYI is an override that `MissionDecisionService.decide`
 *   (extensions/mission-runner/src/tell/questions.ts) accepts from owner actors only
 *   (`owner_required`). `pausedClasses` honours an override only when its actor passes
 *   `isOwnerActor` and the FYI's actor is `mission:auto`, and a `paused: false` event only from an
 *   owner actor. Pinned by `circuit-breaker.test.ts` and `circuit-breaker-resume.test.ts`
 *   ("auto_closed does not unpause", "a non-owner decide on a breaker FYI is refused").
 * - "A resume does not re-trip on the failures that piled up while paused": the resume time
 *   (`counted_until` on the `breaker { paused: false }` event, or the override's `at`) is a cutoff
 *   per class; actions finished at or before it do not count. Pinned by
 *   `circuit-breaker-resume.test.ts`, "resume does not immediately re-trip".
 * - "An owner's own undo or rollback is not a failure": an `undo` or `rollback` row whose intent
 *   event was written by an owner actor (`isOwnerActor`) counts toward neither `reverts_24h` nor
 *   a deploy's "rolled back" test. Pinned by `circuit-breaker-resume.test.ts`.
 * Limitations: failed deploys are `deploy` rows in state `failed` plus deploys that have a
 * `rollback` child (the canary's); a deploy that is healthy but wrong is not seen. A paused class
 * stays paused until an owner acts; the 24 h window only decides what counts toward a trip.
 * `isClassPaused` scans the mission's events on every call (no cache), so the grant gate pays one
 * event read per gated call.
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
  /**
   * The mission's charter: thresholds (`null` or no `breaker` block uses the defaults) and its
   * `level`, which caps the breaker at one step below it. No `level`: no cap.
   */
  charter: (missionId: string) => Promise<{
    level?: number | undefined;
    breaker?: { failed_deploys_24h?: number | undefined; reverts_24h?: number | undefined };
  } | null>;
  /** The report card for a standard-mode demotion. Best effort: a throw never undoes the trip. */
  report?: (mission: Mission, text: string) => Promise<void>;
  /** One write transaction on the handle `audit` appends to (`MissionStore.atomic`); absent, `fn` just runs. */
  atomic?: <T>(fn: () => T) => T;
  now?: () => number;
}

/** What `unpauseClass` needs: the events to read, the audit to append to, and a clock. */
export interface UnpauseDeps {
  store: Pick<MissionStoreNoUpdate, 'listEvents'>;
  audit: Pick<MissionAudit, 'append'>;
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
 * What a mission's events say about the breaker: the classes paused now (with the failure count
 * that paused each) and, per class, when an owner last resumed it (ms). A `breaker` event with
 * `{ class, paused: true }` pauses; `{ paused: false }` from an owner actor resumes (its
 * `counted_until`, else its `at`, is the cutoff). An owner's "Resume" (option 1) on a breaker FYI
 * (`key: "breaker:<class>:..."`, written by `mission:auto`) resumes too, at the override's `at`,
 * unless a newer trip has paused the class since. Only a `decision` with code `override` counts:
 * `auto_closed` and `default_applied` do not. Pure.
 */
function scan(events: readonly MissionEvent[]): {
  paused: Map<string, number>;
  resumedAt: Map<string, number>;
} {
  const paused = new Map<string, number>();
  const resumedAt = new Map<string, number>();
  const fyiClass = new Map<string, string>();
  const resume = (cls: string, at: number): void => {
    paused.delete(cls);
    resumedAt.set(cls, Math.max(resumedAt.get(cls) ?? 0, at));
  };
  for (const e of events) {
    const p = parse(e);
    const at = Date.parse(e.at);
    if (e.kind === 'breaker' && typeof p.class === 'string' && typeof p.paused === 'boolean') {
      if (p.paused) {
        paused.set(p.class, typeof p.count === 'number' ? p.count : 0);
        for (const [id, cls] of fyiClass) if (cls === p.class) fyiClass.delete(id);
      } else if (isOwnerActor({ id: e.actor })) {
        resume(p.class, typeof p.counted_until === 'number' ? p.counted_until : at);
      }
    } else if (
      e.kind === 'fyi' &&
      e.actor === 'mission:auto' &&
      typeof p.key === 'string' &&
      p.key.startsWith('breaker:')
    ) {
      const cls = p.key.split(':')[1];
      if (cls !== undefined) fyiClass.set(e.id, cls);
    } else if (
      e.kind === 'decision' &&
      p.code === 'override' &&
      p.option === 1 &&
      e.parentId !== null &&
      isOwnerActor({ id: e.actor })
    ) {
      const cls = fyiClass.get(e.parentId);
      if (cls !== undefined && paused.has(cls)) resume(cls, at);
    }
  }
  return { paused, resumedAt };
}

/** The classes a mission has paused, with the failure count that paused each, oldest first. */
export function pausedClasses(events: readonly MissionEvent[]): Map<string, number> {
  return scan(events).paused;
}

export interface PausedClass {
  class: string;
  label: string;
  failures: number;
}

/** The paused classes as a surface shows them: the class, its plain label and the failure count. */
export function pausedClassesOf(events: readonly MissionEvent[]): PausedClass[] {
  return [...pausedClasses(events)].map(([cls, failures]) => ({
    class: cls,
    label: labelOf(cls),
    failures,
  }));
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
  paused: readonly PausedClass[],
): { actionClass: string; failures: number } | undefined {
  const last = paused.at(-1);
  return last === undefined ? undefined : { actionClass: last.label, failures: last.failures };
}

/**
 * An owner lifts a pause. Only an owner actor (`owner_required`); `not_paused` when the class is
 * not paused. Records `counted_until` (now), so the failures that piled up while paused do not trip
 * the breaker again (`scan`). The one writer of `breaker { paused: false }`.
 */
export function unpauseClass(
  deps: UnpauseDeps,
  missionId: string,
  cls: string,
  actor: MissionActor,
): { ok: true } | { ok: false; code: string } {
  if (!isOwnerActor({ id: actor })) return { ok: false, code: 'owner_required' };
  if (!isClassPaused(deps.store, missionId, cls)) return { ok: false, code: 'not_paused' };
  deps.audit.append({
    missionId,
    kind: 'breaker',
    actor,
    payload: { class: cls, paused: false, counted_until: deps.now?.() ?? Date.now() },
  });
  return { ok: true };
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
    const { paused, resumedAt } = scan(events);
    const counted = new Set<string>();
    for (const e of events) {
      const list = e.kind === 'breaker' ? parse(e).action_ids : undefined;
      if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') counted.add(id);
    }
    const byOwner = new Set(events.filter((e) => isOwnerActor({ id: e.actor })).map((e) => e.id));
    const trips = this.#trips(missionId, charter, {
      counted,
      resumedAt,
      byOwner,
      paused: yolo ? paused : new Map(),
    });
    if (trips.length === 0) return { tripped: false };
    return yolo ? this.#pause(mission, trips) : this.#demote(mission, trips, charter?.level);
  }

  #trips(
    missionId: string,
    charter: Awaited<ReturnType<CircuitBreakerDeps['charter']>>,
    seen: {
      counted: Set<string>;
      /** Per class, the last owner resume (ms): what finished at or before it is already counted. */
      resumedAt: Map<string, number>;
      /** Ids of events an owner actor wrote: an owner's own undo or rollback is not a failure. */
      byOwner: Set<string>;
      paused: Map<string, number>;
    },
  ): Trip[] {
    const { counted, resumedAt, byOwner, paused } = seen;
    const since = (this.#d.now?.() ?? Date.now()) - BREAKER_WINDOW_MS;
    const all = this.#d.store.listActions(missionId);
    const inWindow = (a: MissionAction, cls?: string): boolean => {
      const at = Date.parse(a.finishedAt ?? a.createdAt);
      return (
        at > since && !counted.has(a.id) && (cls === undefined || at > (resumedAt.get(cls) ?? 0))
      );
    };
    const out: Trip[] = [];

    const rolled = new Set(
      all
        .filter(
          (a) =>
            a.actionClass === 'rollback' && a.parentActionId !== null && !byOwner.has(a.eventId),
        )
        .map((a) => a.parentActionId),
    );
    const failed = all.filter(
      (a) =>
        a.actionClass === 'deploy' &&
        (a.state === 'failed' || rolled.has(a.id)) &&
        inWindow(a, 'deploy'),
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

    // The class a revert is about: a rollback is of a deploy, an undo of its parent's class.
    const classOf = (r: MissionAction): string | undefined =>
      r.actionClass === 'rollback'
        ? 'deploy'
        : all.find((a) => a.id === r.parentActionId)?.actionClass;
    const reverts = all.filter(
      (a) =>
        (a.actionClass === 'undo' || a.actionClass === 'rollback') &&
        a.state === 'done' &&
        !byOwner.has(a.eventId) &&
        inWindow(a, classOf(a)),
    );
    const revertMax = charter?.breaker?.reverts_24h ?? DEFAULT_REVERTS;
    if (reverts.length >= revertMax) {
      const byClass = new Map<string, number>();
      for (const r of reverts) {
        const cls = classOf(r);
        if (cls !== undefined && !NEVER_PAUSED.includes(cls))
          byClass.set(cls, (byClass.get(cls) ?? 0) + 1);
      }
      const top = [...byClass].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      if (top === null || !paused.has(top)) {
        // A counted rollback marks its parent deploy counted too, so it is not a second failure.
        const parents = reverts.flatMap((r) =>
          r.actionClass === 'rollback' && r.parentActionId !== null ? [r.parentActionId] : [],
        );
        out.push({
          trigger: 'reverts_24h',
          count: reverts.length,
          threshold: revertMax,
          ids: [...ids(reverts), ...parents],
          cls: top,
        });
      }
    }
    return out;
  }

  #atomic<T>(fn: () => T): T {
    return this.#d.atomic === undefined ? fn() : this.#d.atomic(fn);
  }

  async #demote(
    mission: Mission,
    trips: Trip[],
    charterLevel: number | undefined,
  ): Promise<BreakerOutcome> {
    const { machine, audit } = this.#d;
    const from = mission.level;
    // One step below the charter at most: a row already under its charter is the brake an owner
    // lifts (promote only raises a row that is exactly one under).
    const capped = charterLevel !== undefined && from < charterLevel;
    const to = from > 0 && !capped ? ((from - 1) as MissionLevel) : null;
    // The level move and its events are one transaction: a failed append leaves the level as it was.
    this.#atomic(() => {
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
            ...(capped ? { capped: true } : {}),
            from,
            to: to ?? from,
          },
        });
      }
    });
    const first = trips[0];
    if (first !== undefined && this.#d.report !== undefined) {
      const what =
        first.trigger === 'failed_deploys_24h' ? 'Deploying failed' : 'Changes were undone';
      const text =
        to !== null
          ? `${what} ${first.count} times in the last 24 hours, so ${mission.title} moved down one step, to level ${to}. Promote it when you want it back.`
          : capped
            ? `${what} ${first.count} times in the last 24 hours. ${mission.title} stays at level ${from}, already a step below its charter. Promote it or save the charter when you want it back.`
            : `${what} ${first.count} times in the last 24 hours. ${mission.title} is already at its lowest level.`;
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
    const cards: Array<{ cls: string; count: number; key: string }> = [];
    for (const t of trips) {
      // A trip that names no class (reverts of undo rows only) is recorded and pauses nothing.
      audit.append({
        missionId: mission.id,
        kind: 'breaker',
        actor: 'system',
        payload: {
          trigger: t.trigger,
          ...(t.cls === null ? {} : { class: t.cls, paused: true }),
          count: t.count,
          threshold: t.threshold,
          action_ids: t.ids,
          mode: 'yolo',
        },
      });
      if (t.cls === null) continue;
      pausedClass ??= t.cls;
      cards.push({
        cls: t.cls,
        count: t.count,
        key: `breaker:${t.cls}:${t.trigger}:${t.ids[0] ?? ''}`,
      });
    }
    // Every pause is stored before any FYI is sent, so a throwing `ask` cannot leave a trip
    // unrecorded; the pause stands and `unpauseClass` lifts it (`circuit-breaker-resume.test.ts`,
    // "a pause stands when the FYI throws").
    let failure: unknown;
    for (const c of cards) {
      try {
        // The FYI never asks: under YOLO `ask` records the default ("Keep paused") and sends a card.
        await questions.ask({
          missionId: mission.id,
          text: `${labelOf(c.cls)} is paused after ${c.count} failures. Everything else continues.`,
          options: [{ label: 'Keep paused' }, { label: `Resume ${labelOf(c.cls).toLowerCase()}` }],
          recommended: 0,
          key: c.key,
        });
      } catch (err) {
        failure ??= err;
      }
    }
    if (failure !== undefined) throw failure;
    return { tripped: true, mode: 'yolo', ...(pausedClass !== undefined ? { pausedClass } : {}) };
  }

  /** An owner lifts a pause (`unpauseClass`). */
  async unpause(
    missionId: string,
    cls: string,
    actor: MissionActor,
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    return unpauseClass(this.#d, missionId, cls, actor);
  }
}
