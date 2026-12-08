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
import {
  classifyFailure,
  DIAGNOSIS_CAP,
  type Diagnosis,
  ethosBugSentence,
  ownerPausedIn,
} from './diagnose';
import type { EvidenceSignal } from './diagnose-evidence';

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
 * - "Only an owner un-pauses, except the YOLO cool-down": `unpauseClass` refuses a non-owner actor
 *   (`owner_required`); the owner choosing "Resume" on the breaker FYI is an override that
 *   `MissionDecisionService.decide` (extensions/mission-runner/src/tell/questions.ts) accepts from
 *   owner actors only (`owner_required`). `pausedClasses` honours an override only when its actor
 *   passes `isOwnerActor` and the FYI's actor is `mission:auto`, and a `paused: false` event only
 *   from an owner actor or, with `auto_resume: true`, from `mission:auto`. The one writer of that
 *   second kind is `MissionCircuitBreaker.check` (`#autoResume`), and only while YOLO is active.
 *   Pinned by `circuit-breaker.test.ts` and `circuit-breaker-resume.test.ts` ("auto_closed does not
 *   unpause", "a non-owner decide on a breaker FYI is refused").
 * - "Under YOLO a pause ends on its own and nobody is asked": a paused class resumes after a
 *   cool-down (`coolDownMs`: 15 minutes, doubling per earlier auto-resume, at most 4 hours) with a
 *   `decision` row (`mission:auto`, via `mission_yolo`, policy `yolo.breaker.auto_resume`) and a
 *   stored FYI. After `MAX_AUTO_RESUMES` auto-resumes since the owner last resumed the class, the
 *   next trip keeps it paused (decision `breaker_held`, policy `yolo.breaker.hold`); the FYI says so
 *   and the paused class shows as the mission's breaker status (`breakerStatusOf`). Never a question.
 *   Pinned by `circuit-breaker-yolo-auto-resume.test.ts`.
 * - "The trip that would hold is diagnosed first" (plan D1): `#diagnose` classifies the trip's failing calls
 *   (their stored outcomes) with `classifyFailure`. Outside Ethos (`environment`, `agent_code`) and under
 *   `DIAGNOSIS_CAP` diagnoses since the owner's last resume, the hold becomes a `breaker_diagnosed` decision
 *   and the cool-downs start again (`scan` resets the auto-resume count). An Ethos bug, `unknown` or a spent
 *   cap holds (`breaker_held` carries the diagnosis); an Ethos bug's FYI is the loud alert and `BlockedTracker`
 *   shows `ethos_bug_suspected` (`breakerEthosBug`). Pinned by `circuit-breaker-diagnose.test.ts`.
 * - "A resume does not re-trip on the failures that piled up while paused": the resume time
 *   (`counted_until` on the `breaker { paused: false }` event, or the override's `at`) is a cutoff
 *   per class; actions finished at or before it do not count. Pinned by
 *   `circuit-breaker-resume.test.ts`, "resume does not immediately re-trip".
 * - "An owner's own undo or rollback is not a failure": an `undo` or `rollback` row whose intent
 *   event was written by an owner actor (`isOwnerActor`) counts toward neither `reverts_24h` nor
 *   a deploy's "rolled back" test. Pinned by `circuit-breaker-resume.test.ts`.
 * Limitations: failed deploys are `deploy` rows in state `failed` plus deploys that have a
 * `rollback` child (the canary's); a deploy that is healthy but wrong is not seen. In standard mode
 * (and under YOLO once held) a paused class stays paused until an owner acts; the 24 h window only
 * decides what counts toward a trip. An auto-resume happens on the first `check` after the
 * cool-down, so it is as late as the tick interval.
 * `isClassPaused` scans the mission's events on every call (no cache), so the grant gate pays one
 * event read per gated call.
 */

export const DEFAULT_FAILED_DEPLOYS = 2;
export const DEFAULT_REVERTS = 3;
export const BREAKER_WINDOW_MS = 24 * 60 * 60 * 1000;
/** YOLO: the first cool-down before a paused class resumes on its own. */
export const BREAKER_COOLDOWN_MS = 15 * 60 * 1000;
/** YOLO: the longest cool-down, whatever the number of re-trips. */
export const BREAKER_COOLDOWN_MAX_MS = 4 * 60 * 60 * 1000;
/** YOLO: auto-resumes since the owner last resumed a class; the trip after the last one holds it. */
export const MAX_AUTO_RESUMES = 3;

/** The cool-down after `resumes` earlier auto-resumes: 15 min, doubling, capped at 4 h. */
export const coolDownMs = (resumes: number): number =>
  Math.min(BREAKER_COOLDOWN_MS * 2 ** resumes, BREAKER_COOLDOWN_MAX_MS);

const minutes = (ms: number): string => `${Math.round(ms / 60000)} minutes`;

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
 * `auto_closed` and `default_applied` do not. A `{ paused: false, auto_resume: true }` event by
 * `mission:auto` (the YOLO cool-down, `#autoResume`) resumes too and counts toward
 * `autoResumes`, which an owner resume sets back to 0. Pure.
 */
function scan(events: readonly MissionEvent[]): {
  paused: Map<string, number>;
  resumedAt: Map<string, number>;
  /** Per class, when its current pause began (ms). */
  pausedAt: Map<string, number>;
  /** Per class, YOLO auto-resumes since the owner last resumed it. */
  autoResumes: Map<string, number>;
  /** Per class, diagnoses that restarted the cool-downs (`breaker_diagnosed`) since the owner last resumed it. */
  diagnosed: Map<string, number>;
} {
  const paused = new Map<string, number>();
  const resumedAt = new Map<string, number>();
  const pausedAt = new Map<string, number>();
  const autoResumes = new Map<string, number>();
  const diagnosed = new Map<string, number>();
  const fyiClass = new Map<string, string>();
  const resume = (cls: string, at: number, auto = false): void => {
    paused.delete(cls);
    pausedAt.delete(cls);
    resumedAt.set(cls, Math.max(resumedAt.get(cls) ?? 0, at));
    autoResumes.set(cls, auto ? (autoResumes.get(cls) ?? 0) + 1 : 0);
    if (!auto) diagnosed.set(cls, 0);
  };
  for (const e of events) {
    const p = parse(e);
    const at = Date.parse(e.at);
    if (
      e.kind === 'decision' &&
      e.actor === 'mission:auto' &&
      p.code === 'breaker_diagnosed' &&
      typeof p.class === 'string'
    ) {
      // A diagnosis that found the failures outside Ethos restarts the class's cool-downs (count reset).
      autoResumes.set(p.class, 0);
      diagnosed.set(p.class, (diagnosed.get(p.class) ?? 0) + 1);
    } else if (
      e.kind === 'breaker' &&
      typeof p.class === 'string' &&
      typeof p.paused === 'boolean'
    ) {
      const cutoff = typeof p.counted_until === 'number' ? p.counted_until : at;
      if (p.paused) {
        paused.set(p.class, typeof p.count === 'number' ? p.count : 0);
        pausedAt.set(p.class, at);
        for (const [id, cls] of fyiClass) if (cls === p.class) fyiClass.delete(id);
      } else if (isOwnerActor({ id: e.actor })) {
        resume(p.class, cutoff);
      } else if (e.actor === 'mission:auto' && p.auto_resume === true && paused.has(p.class)) {
        resume(p.class, cutoff, true);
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
  return { paused, resumedAt, pausedAt, autoResumes, diagnosed };
}

/**
 * The Ethos bug a held class is paused for (plan D1): the newest `breaker_held` decision of a class that is
 * still paused, when its diagnosis says `ethos_bug`. `BlockedTracker` shows it as `ethos_bug_suspected`.
 */
export function breakerEthosBug(
  events: readonly MissionEvent[],
): { summary: string; goalId: string; excerpt: string } | undefined {
  const { paused } = scan(events);
  const seen = new Set<string>();
  for (const e of [...events].reverse()) {
    if (e.kind !== 'decision' || e.actor !== 'mission:auto') continue;
    const p = parse(e);
    if (p.code !== 'breaker_held' || typeof p.class !== 'string' || !paused.has(p.class)) continue;
    if (seen.has(p.class)) continue;
    seen.add(p.class);
    if (p.ethos_bug !== true) continue;
    return {
      summary: typeof p.summary === 'string' ? p.summary : `${labelOf(p.class)} kept failing`,
      goalId: typeof p.goal_id === 'string' ? p.goal_id : 'none',
      excerpt: typeof p.evidence_excerpt === 'string' ? p.evidence_excerpt : 'none recorded',
    };
  }
  return undefined;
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
  appendResume(deps, missionId, cls, actor);
  return { ok: true };
}

/**
 * The `breaker { paused: false }` row itself: written by `unpauseClass` (an owner) and by the YOLO
 * cool-down (`#autoResume`, actor `mission:auto`, `auto_resume: true`). Nothing else writes it.
 */
function appendResume(
  deps: UnpauseDeps,
  missionId: string,
  cls: string,
  actor: MissionActor,
  auto?: { coolDownMs: number },
): MissionEvent {
  return deps.audit.append({
    missionId,
    kind: 'breaker',
    actor,
    payload: {
      class: cls,
      paused: false,
      counted_until: deps.now?.() ?? Date.now(),
      ...(auto !== undefined ? { auto_resume: true, cool_down_ms: auto.coolDownMs } : {}),
    },
  });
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
    const scanned = scan(events);
    const { paused, resumedAt, autoResumes } = scanned;
    // Under YOLO a pause past its cool-down ends here, before trips are counted, so the failures
    // up to the resume (its `counted_until`) do not trip it again at once.
    if (yolo) this.#autoResume(mission, scanned);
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
    return yolo
      ? this.#pause(mission, trips, autoResumes, scanned.diagnosed, events)
      : this.#demote(mission, trips, charter?.level);
  }

  /**
   * YOLO only: every paused class whose cool-down has passed resumes, as `mission:auto`, with a
   * `decision` row and an FYI in one transaction. A class at `MAX_AUTO_RESUMES` stays paused (its
   * trip already recorded `breaker_held`). Updates `s` in place, so the trip count that follows
   * sees the resume.
   */
  #autoResume(mission: Mission, s: ReturnType<typeof scan>): void {
    const now = this.#d.now?.() ?? Date.now();
    for (const [cls] of [...s.paused]) {
      const resumes = s.autoResumes.get(cls) ?? 0;
      if (resumes >= MAX_AUTO_RESUMES) continue;
      const since = s.pausedAt.get(cls);
      const wait = coolDownMs(resumes);
      if (since === undefined || now - since < wait) continue;
      const label = labelOf(cls);
      const text = `${label} resumed on its own after a ${minutes(wait)} pause (resume ${resumes + 1} of ${MAX_AUTO_RESUMES}). If it fails again it pauses for longer.`;
      this.#atomic(() => {
        appendResume({ ...this.#d, now: () => now }, mission.id, cls, 'mission:auto', {
          coolDownMs: wait,
        });
        const fyi = this.#d.audit.append({
          missionId: mission.id,
          kind: 'fyi',
          actor: 'mission:auto',
          payload: {
            code: 'breaker_resumed',
            text,
            options: [],
            decided: { index: 0, label: 'Resumed' },
          },
        });
        this.#d.audit.append({
          missionId: mission.id,
          kind: 'decision',
          actor: 'mission:auto',
          parentId: fyi.id,
          payload: {
            code: 'breaker_auto_resume',
            policy: 'yolo.breaker.auto_resume',
            via: 'mission_yolo',
            class: cls,
            cool_down_ms: wait,
            auto_resumes: resumes + 1,
            reasoning: `The ${minutes(wait)} cool-down after the trip has passed; YOLO resumes the class instead of asking the owner.`,
          },
        });
      });
      s.paused.delete(cls);
      s.resumedAt.set(cls, now);
      s.autoResumes.set(cls, resumes + 1);
    }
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

  /**
   * The diagnosis of a trip's failing calls (plan D1): each action's tool, target and stored outcome (the
   * ledger's `resultJson`, already redacted) is one signal for `classifyFailure`; an owner pause since the
   * first of them counts as an interruption. Also the first goal any of them ran under.
   */
  #diagnose(
    missionId: string,
    actionIds: readonly string[],
    events: readonly MissionEvent[],
  ): { diagnosis: Diagnosis; goalId?: string } {
    const wanted = new Set(actionIds);
    const actions = this.#d.store.listActions(missionId).filter((a) => wanted.has(a.id));
    const outcome = (a: (typeof actions)[number]): string =>
      `${a.toolName} ${a.target} ${a.state}: ${a.resultJson ?? 'no outcome recorded'}`;
    const signals: EvidenceSignal[] = actions.map((a) => ({
      kind: 'error',
      text: outcome(a).slice(0, 1_500),
      at: Date.parse(a.finishedAt ?? a.createdAt),
    }));
    signals.sort((a, b) => a.at - b.at);
    const from = signals[0]?.at ?? 0;
    const diagnosis = classifyFailure({
      signals,
      interrupted: ownerPausedIn(events, from, this.#d.now?.() ?? Date.now()),
    });
    const goalId = actions.find((a) => a.goalId !== null)?.goalId ?? undefined;
    return goalId === undefined ? { diagnosis } : { diagnosis, goalId };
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

  async #pause(
    mission: Mission,
    trips: Trip[],
    autoResumes: ReadonlyMap<string, number>,
    diagnosed: ReadonlyMap<string, number>,
    events: readonly MissionEvent[],
  ): Promise<BreakerOutcome> {
    const { audit, questions } = this.#d;
    let pausedClass: string | undefined;
    const cards: Array<{
      cls: string;
      count: number;
      key: string;
      held: boolean;
      wait: number;
      diagnosis?: Diagnosis;
      goalId?: string;
    }> = [];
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
      let resumes = autoResumes.get(t.cls) ?? 0;
      let held = resumes >= MAX_AUTO_RESUMES;
      let diagnosis: Diagnosis | undefined;
      let goalOf: string | undefined;
      if (held) {
        // The 4th trip: diagnose the failing calls before holding (plan D1). Outside Ethos (environment, the
        // agent's code) and under the diagnosis cap: the cool-downs restart (count reset), recorded. An Ethos
        // bug, `unknown` or a spent cap: held until the owner resumes it. Never a question.
        const { diagnosis: d, goalId } = this.#diagnose(mission.id, t.ids, events);
        diagnosis = d;
        goalOf = goalId;
        const spent = diagnosed.get(t.cls) ?? 0;
        const outside = d.cause === 'environment' || d.cause === 'agent_code';
        const fields = {
          via: 'mission_yolo',
          class: t.cls,
          cause: d.cause,
          rule: d.rule,
          summary: d.summary,
          evidence_excerpt: d.excerpt,
          ...(d.fix !== undefined ? { fix: d.fix } : {}),
          ethos_bug: d.ethosBug,
          ...(goalId !== undefined ? { goal_id: goalId } : {}),
        };
        if (outside && spent < DIAGNOSIS_CAP) {
          audit.append({
            missionId: mission.id,
            kind: 'decision',
            actor: 'mission:auto',
            payload: {
              code: 'breaker_diagnosed',
              policy: 'yolo.breaker.diagnose',
              ...fields,
              action: 'resume',
              diagnoses: spent + 1,
              reasoning: `${labelOf(t.cls)} failed again after ${resumes} automatic resumes, but the diagnosis (${d.cause}: ${d.summary}) is outside Ethos, so the cool-downs start again (diagnosis ${spent + 1} of ${DIAGNOSIS_CAP}).`,
            },
          });
          held = false;
          resumes = 0;
        } else {
          // Recorded as its decision, never asked; the owner resumes it (`unpauseClass` or the FYI).
          audit.append({
            missionId: mission.id,
            kind: 'decision',
            actor: 'mission:auto',
            payload: {
              code: 'breaker_held',
              policy: 'yolo.breaker.hold',
              ...fields,
              auto_resumes: resumes,
              reasoning: `${labelOf(t.cls)} failed again after ${resumes} automatic resumes (${d.cause}: ${d.summary}); it stays paused until the owner resumes it.`,
            },
          });
        }
      }
      cards.push({
        cls: t.cls,
        count: t.count,
        key: `breaker:${t.cls}:${t.trigger}:${t.ids[0] ?? ''}`,
        held,
        wait: coolDownMs(resumes),
        ...(diagnosis !== undefined ? { diagnosis } : {}),
        ...(goalOf !== undefined ? { goalId: goalOf } : {}),
      });
    }
    // Every pause is stored before any FYI is sent, so a throwing `ask` cannot leave a trip
    // unrecorded; the pause stands and `unpauseClass` lifts it (`circuit-breaker-resume.test.ts`,
    // "a pause stands when the FYI throws").
    let failure: unknown;
    for (const c of cards) {
      try {
        // The FYI never asks: under YOLO `ask` records the default (option 0) and sends a card. The
        // owner may still override with option 1, "Resume" (`scan`).
        const label = labelOf(c.cls);
        const d = c.diagnosis;
        const why = d === undefined ? '' : ` Diagnosis: ${d.summary}. Evidence: ${d.excerpt}.`;
        await questions.ask({
          missionId: mission.id,
          text:
            c.held && d?.ethosBug === true
              ? `${label} is paused after ${c.count} failures. ${ethosBugSentence(d.summary, c.goalId ?? 'none', d.excerpt)} It stays paused until you resume it. Everything else continues.`
              : c.held
                ? `${label} is paused after ${c.count} failures. It failed again after ${MAX_AUTO_RESUMES} automatic resumes, so it stays paused until you resume it.${why} Everything else continues.`
                : `${label} is paused after ${c.count} failures. It resumes on its own in ${minutes(c.wait)}.${why} Everything else continues.`,
          options: [
            { label: c.held ? 'Keep paused' : `Resume after ${minutes(c.wait)}` },
            { label: `Resume ${label.toLowerCase()} now` },
          ],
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
