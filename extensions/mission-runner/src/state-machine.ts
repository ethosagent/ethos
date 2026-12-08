import { redactString } from '@ethosagent/safety-redact';
import type {
  BacklogItem,
  Mission,
  MissionActor,
  MissionEventKind,
  MissionLevel,
  MissionMode,
  MissionPauseCode,
  MissionState,
  MissionStopCode,
  MissionStore,
} from '@ethosagent/types';
import { z } from 'zod';
import { isOwnerActor } from './actor';
import { parkItem, settleParkedItem } from './backlog-moves';
import type { MissionAudit } from './tell/audit';

type MachineStore = Pick<
  MissionStore,
  | 'getMission'
  | 'listMissions'
  | 'updateMission'
  | 'atomic'
  | 'listBacklog'
  | 'setBacklogState'
  | 'findBacklogByGoalId'
  | 'listEvents'
>;

/** Longest pause or stop message kept; a longer one is cut (the code carries the meaning). */
export const MAX_REASON_CHARS = 500;

export interface MissionStateMachineDeps {
  /** The RAW store (not a view): the machine is the only holder of its row update. */
  store: MachineStore;
  /**
   * The single writer of events; the machine never appends to the store itself. It MUST append
   * through the same store handle as `store`, so its events join the machine's transaction
   * (`store.atomic`): wiring builds both from one `SQLiteMissionStore` (`compose-missions.ts`,
   * `real-fixtures.ts`).
   */
  audit: Pick<MissionAudit, 'append'>;
  /** Extra redaction patterns for reason text (the same shape `MissionAudit` takes). */
  redactPatterns?: string[];
}

export interface PauseReason {
  code: MissionPauseCode;
  message: string;
}
export interface StopReason {
  code: MissionStopCode;
  message: string;
}

/**
 * What `transition` may change. Unset fields stay as they are. `pausedReason` is required when the
 * mission enters `paused` and is cleared (code and message) whenever it leaves `paused`;
 * `stopReason` is only valid with `stopped` or `ended`.
 */
export interface MissionChange {
  state?: MissionState;
  /**
   * Required (and must equal the row's `charterSha256`) for `draft` to `active`: the owner activates
   * the charter they reviewed, not whatever a later save left in the row. Else `charter_conflict`.
   */
  expectedCharterSha256?: string;
  level?: MissionLevel;
  mode?: MissionMode;
  pausedReason?: PauseReason | null;
  stopReason?: StopReason | null;
  /**
   * The constitution's `missions.maxConcurrent`, read by the caller. A move into `active` (draft
   * activation, resume) refuses `max_concurrent_reached` when that many missions are already
   * active. Counted inside the move's transaction, so two processes cannot both take the last
   * slot. Unset means no ceiling. Callers: `composeMissions.transition`, `MissionRunner`'s kill
   * switch resume and `MissionCharterService.save` (a resume); pinned by `max-concurrent.test.ts`.
   */
  maxActive?: number | undefined;
}

/** The columns a charter save owns besides state, level and mode; written in the same update. */
export interface CharterColumns {
  personalityId: string;
  title: string;
  charterSha256: string;
  grantVersion?: number;
}

export interface ApplyCharterInput {
  actor: MissionActor;
  columns: CharterColumns;
  /**
   * Compare-and-set: the `charterSha256` the save read from the row. A different current value
   * refuses with `charter_conflict` and the store update itself is guarded by it.
   */
  expectedRowSha: string;
  /** SHA-256 of the canonical grant JSON before and after; carried on the `grant_changed` event. */
  grantHashes?: { from: string; to: string };
  level: MissionLevel;
  mode: MissionMode;
  /** Move a `paused` mission back to `active` in the same update (the charter save resolved the pause). */
  resume?: boolean;
  /** The `maxActive` of the resume (`MissionChange.maxActive`). */
  maxActive?: number | undefined;
}

/**
 * The write capability only `MissionCharterService` receives (`createMissionStateMachine`). The
 * exported class has no `applyCharter`, so a holder of the machine cannot write charter columns.
 */
export interface MissionCharterPort {
  applyCharter(missionId: string, input: ApplyCharterInput): Mission;
}

const TERMINAL: readonly MissionState[] = ['stopped', 'ended'];
const isTerminal = (s: MissionState): boolean => TERMINAL.includes(s);

/** Legal moves out of each state. `stopped` and `ended` have none. Enforcer: `checkMove`. */
const MOVES: Record<MissionState, readonly MissionState[]> = {
  draft: ['active', 'stopped', 'ended'],
  active: ['paused', 'stopped', 'ended'],
  paused: ['active', 'stopped', 'ended'],
  stopped: [],
  ended: [],
};

const conflict = (why: string): Error => new Error(`charter_conflict: ${why}`);
let portOf: ((machine: MissionStateMachine) => MissionCharterPort) | undefined;
const illegal = (why: string): Error => new Error(`illegal_transition: ${why}`);
const ownerRequired = (why: string): Error => new Error(`owner_required: ${why}`);

/**
 * The valid pause and stop codes. Typed `Record`s, so a new `MissionPauseCode` or `MissionStopCode`
 * fails to compile until it is listed; they are also the run-time sets (`validateChange`) and
 * `real-store.test.ts` pins them equal to the CHECK lists in the mission-store schema.
 */
export const PAUSE_CODES: Record<MissionPauseCode, true> = {
  owner_paused: true,
  reassign_pending: true,
  charter_changed_outside_service: true,
  charter_row_mismatch: true,
  charter_invalid: true,
  yolo_not_allowed: true,
  missions_disabled: true,
};
export const STOP_CODES: Record<MissionStopCode, true> = {
  owner_stopped: true,
  stop_condition: true,
  system_stopped: true,
};

/** Keys the machine writes itself; a caller's `extra` may not carry them. */
const RESERVED_EXTRA = ['resumed_from', 'from', 'to', 'state', 'reason_code', 'approved_by'];
const MAX_EXTRA_BYTES = 4096;

/** Leaving a pause by code: `missions_disabled` is the kill switch (system or owner); the rest are the owner's. */
function mayLeave(code: MissionPauseCode | null, actor: MissionActor): boolean {
  if (isOwnerActor({ id: actor })) return true;
  return code === 'missions_disabled' && actor === 'system';
}

type Reason<C> = { code: C; message: string };

/** First `MAX_REASON_CHARS` code points of `text`; never splits a surrogate pair. */
function clip(text: string): string {
  const points = Array.from(text);
  const cut = points.length <= MAX_REASON_CHARS ? text : points.slice(0, MAX_REASON_CHARS).join('');
  return cut.replace(LONE_SURROGATE, '\uFFFD');
}

/** A high surrogate without its low half, or a low one without its high half. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * A reason with a valid code and a string message REDACTED first, then cut to `MAX_REASON_CHARS`
 * code points (cutting first would leave half a secret the redactor no longer recognises).
 * Throws before any event.
 */
function checkReason<C extends string>(
  reason: Reason<C> | null | undefined,
  codes: Record<C, true>,
  what: 'pause' | 'stop',
  patterns: string[] | undefined,
): Reason<C> | null | undefined {
  if (reason === null || reason === undefined) return reason;
  if (typeof reason !== 'object') throw new Error(`invalid_reason_code: ${what} reason`);
  if (typeof reason.code !== 'string' || !Object.hasOwn(codes, reason.code)) {
    throw new Error(`invalid_reason_code: ${what} code "${String(reason.code)}"`);
  }
  if (typeof reason.message !== 'string') {
    throw new Error(`invalid_reason_message: ${what} message must be a string`);
  }
  return { code: reason.code, message: clip(redactString(reason.message, patterns)) };
}

/** `payload.backlogItemId` of a `backlog_item` event, or null when the payload is not that shape. */
const BacklogItemPayload = z.object({ backlogItemId: z.string() });

/** Also read by `featureDiscovery` to find the items whose event is missing. */
export function backlogIdOf(payloadJson: string): string | null {
  try {
    const parsed = BacklogItemPayload.safeParse(JSON.parse(payloadJson));
    return parsed.success ? parsed.data.backlogItemId : null;
  } catch {
    return null;
  }
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/**
 * Every type and range check, BEFORE any event is appended (Q1, Q11): a bad value throws and writes
 * nothing. Returns the change with reasons normalised.
 */
function validateChange(
  change: MissionChange,
  rawExtra: Record<string, unknown>,
  actor: MissionActor,
  patterns: string[] | undefined,
  input?: ApplyCharterInput,
): { change: MissionChange; extra: Record<string, unknown> } {
  if (typeof actor !== 'string') throw new Error('invalid_actor: actor must be a string');
  if (change.state !== undefined && !Object.hasOwn(MOVES, change.state)) {
    throw new Error(`invalid_state: ${String(change.state)}`);
  }
  if (
    change.level !== undefined &&
    !(Number.isInteger(change.level) && change.level >= 0 && change.level <= 4)
  ) {
    throw new Error(`invalid_level: ${String(change.level)}`);
  }
  if (change.mode !== undefined && change.mode !== 'standard' && change.mode !== 'yolo') {
    throw new Error(`invalid_mode: ${String(change.mode)}`);
  }
  if (
    change.maxActive !== undefined &&
    !(Number.isInteger(change.maxActive) && change.maxActive >= 0)
  ) {
    throw new Error(`invalid_column: maxActive ${String(change.maxActive)}`);
  }
  if (
    change.expectedCharterSha256 !== undefined &&
    typeof change.expectedCharterSha256 !== 'string'
  ) {
    throw new Error('invalid_column: expectedCharterSha256 must be a string');
  }
  const pausedReason = checkReason(change.pausedReason, PAUSE_CODES, 'pause', patterns);
  const stopReason = checkReason(change.stopReason, STOP_CODES, 'stop', patterns);
  if (input !== undefined) {
    const c = input.columns;
    if (!isText(c.personalityId)) throw new Error('invalid_column: personalityId');
    if (typeof c.title !== 'string') throw new Error('invalid_column: title');
    if (!isText(c.charterSha256)) throw new Error('invalid_column: charterSha256');
    if (
      c.grantVersion !== undefined &&
      !(Number.isInteger(c.grantVersion) && c.grantVersion >= 1)
    ) {
      throw new Error('invalid_column: grantVersion');
    }
    if (typeof input.expectedRowSha !== 'string') throw new Error('invalid_column: expectedRowSha');
  }
  // ONE serialisation: the size check and the stored context see the same bytes, so a `toJSON`
  // that answers differently the second time cannot slip past the cap.
  let text: string | undefined;
  try {
    text = JSON.stringify(rawExtra);
  } catch {
    throw new Error('invalid_extra: not JSON-serialisable');
  }
  if (text === undefined) throw new Error('invalid_extra: not JSON-serialisable');
  if (Buffer.byteLength(text, 'utf8') > MAX_EXTRA_BYTES) {
    throw new Error(`invalid_extra: more than ${MAX_EXTRA_BYTES} bytes`);
  }
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_extra: must be an object');
  }
  const extra = parsed as Record<string, unknown>;
  if (Object.hasOwn(extra, '__proto__')) throw new Error('invalid_extra: key "__proto__"');
  const reserved = RESERVED_EXTRA.filter((k) => Object.hasOwn(extra, k));
  if (reserved.length > 0) throw new Error(`invalid_extra: reserved keys ${reserved.join(', ')}`);
  return {
    change: {
      ...change,
      ...(pausedReason !== undefined ? { pausedReason } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
    },
    extra,
  };
}

/**
 * The single owner of mission state, level, mode, the pause and stop reasons and the charter columns
 * (Global constraints, single owners). It is the ONLY code that calls the store's row-update method
 * outside the store package; `single-owner.test.ts` scans every non-test source for that identifier.
 * Everyone else gets a store view WITHOUT it (`createMissionStoreView`, `store-view.ts`).
 * `commit` owns the state, level, mode, personality and reason rules (who may move, raise, resume
 * or relabel). Widening a GRANT or the spend caps is not decided here: `MissionCharterService.save`
 * enforces it (`describeWidening`), and the charter port that writes charter columns is reachable
 * only from the service (the machine's dependencies are ES-private, `private-deps.test.ts`).
 *
 * - Table: `stopped` and `ended` are terminal and immutable (no state, level, mode or reason
 *   change, `state-machine-hardening.test.ts`; the store adds a BEFORE UPDATE trigger,
 *   `real-store.test.ts`); `draft` to `active` needs an owner actor (`isOwnerActor`) AND
 *   `expectedCharterSha256` equal to the row's (`charter_conflict`); `active` and `paused` move to
 *   each other; stopping or ending is for the owner or `system`. An illegal move throws
 *   `illegal_transition` and writes nothing.
 * - Charter capability: `applyCharter` is not on this class. `createMissionStateMachine` returns
 *   `{ machine, charterPort }` and only `MissionCharterService` is handed the port
 *   (`single-owner.test.ts`, `charter-port.test.ts`). The port is compare-and-set: it carries the
 *   row SHA-256 the save read, `commit` refuses `charter_conflict` when the row differs and the
 *   store update is guarded by it. A personality change needs an owner actor in `commit`.
 * - Raises: `transition` may only LOWER the level or move `yolo` to `standard`. `applyCharter`
 *   may raise, but ONLY for an owner actor, compared with the CURRENT ROW (the row may sit below
 *   the charter after a system demote): else `owner_required` and nothing is written.
 * - Resume: leaving `paused` depends on the stored code. `missions_disabled` is resumed by
 *   `system` or an owner; every other code needs an owner actor (`mayLeave`). ANY reason-only change
 *   while paused (new code, new message, or clearing it) needs that same actor.
 * - Validation (actor and column types, level 0..4 integer, mode, codes, string messages cut to
 *   `MAX_REASON_CHARS`, `extra`) runs BEFORE any event is appended.
 * - Every change is ONE guarded `update` call in the same transaction as its audit events: all of
 *   them commit or none do, never a new row without its events. Events: `level_changed`
 *   and `mode_changed` whenever the level or mode changes (no raise is eventless), `state_changed`
 *   (a state move, or a pause or stop reason that changed with the state unchanged) and, whenever a
 *   charter column changes, `grant_changed` (the grant version moved) or `fyi` (sha, personality or
 *   title only), with the old and new `charterSha256`, personality and grant version. Property test:
 *   `state-machine-property.test.ts`, "N4 property: no row change without an event".
 *   The machine's keys come first; caller data is nested under `context`, capped at
 *   `MAX_EXTRA_BYTES`, and may not use `RESERVED_EXTRA` keys.
 * - ONE transaction: the row read, every check, the events and the update run inside
 *   `store.atomic` (`BEGIN IMMEDIATE`), so the row the machine decides on is the row it writes
 *   even with another process on the same db file, and a refusal or a failed write rolls the
 *   events back (`cross-process.test.ts`: owner pause vs tick pause, system resume vs owner
 *   relabel, a lost port write leaves no events). The audit must append through the same store
 *   handle (`MissionStateMachineDeps.audit`).
 * - Reason text is redacted, then cut on code points, BEFORE it reaches the row or an event
 *   (`secrev3-fixes.test.ts`, SF-5).
 * Limitation: the in-memory fakes used by unit tests roll back by snapshot, not by SQL. That an
 * actor id is genuine is the calling surface's job; the enforcers are named in `actor.ts`.
 */
export class MissionStateMachine {
  static {
    portOf = (machine) => ({
      applyCharter: (missionId, input) => machine.#applyCharter(missionId, input),
    });
  }

  readonly #deps: MissionStateMachineDeps;

  constructor(deps: MissionStateMachineDeps) {
    // A store VIEW (no row update, no transaction) would let events land with no row write.
    if (
      typeof deps.store?.updateMission !== 'function' ||
      typeof deps.store.atomic !== 'function'
    ) {
      throw new Error('raw_store_required: the machine needs the raw mission store, not a view');
    }
    this.#deps = deps;
  }

  /**
   * The owner adopts or rejects one `proposed` backlog item: ONE transaction that appends a
   * `decision` event (child of the item's `backlog_item` event when there is one, `payload.reason`
   * clipped and redacted) and moves the item, storing that event as its `decision_event_id`, so a
   * later `would_build` has a parent. Owner actors only (`owner_required`); the mission must exist
   * and not be stopped or ended; an item that is not `proposed` is refused (`illegal_transition`).
   * Pinned by `decide-idea.test.ts`.
   */
  decideIdea(
    missionId: string,
    itemId: string,
    decision: 'adopt' | 'reject',
    actor: MissionActor,
    reason?: string,
  ): BacklogItem {
    if (typeof actor !== 'string') throw new Error('invalid_actor: actor must be a string');
    if (decision !== 'adopt' && decision !== 'reject') {
      throw new Error(`invalid_decision: ${String(decision)}`);
    }
    if (!isOwnerActor({ id: actor })) {
      throw ownerRequired('only an owner actor can adopt or reject an idea');
    }
    return this.#decideBacklog(missionId, itemId, decision, actor, reason);
  }

  /**
   * The mission adopts a `proposed` item itself (plan D4's auto-adopt, `ActBridge`): the same one
   * transaction as `decideIdea`, `adopt` only, and only as `mission:auto` or `mission:<missionId>`
   * (`actor_not_mission`: another mission's id or an owner id is refused). Whether the adoption is
   * allowed (grant, budget, scope) is the bridge's check; pinned by `act-backlog.test.ts`.
   */
  adoptByMission(
    missionId: string,
    itemId: string,
    actor: MissionActor,
    reason?: string,
  ): BacklogItem {
    if (actor !== 'mission:auto' && actor !== `mission:${missionId}`) {
      throw new Error(`actor_not_mission: ${String(actor)} cannot adopt for ${missionId}`);
    }
    return this.#decideBacklog(missionId, itemId, 'adopt', actor, reason);
  }

  /**
   * The mission refuses a `proposed` item itself (YOLO's answer to a plan item outside the grant or
   * budget, `act/plan-adopt.ts`): the same transaction as `adoptByMission`, `reject` only, mission
   * actors only (`actor_not_mission`), the reason in the `decision` event. Pinned by `plan-adopt.test.ts`.
   */
  rejectByMission(
    missionId: string,
    itemId: string,
    actor: MissionActor,
    reason: string,
  ): BacklogItem {
    if (actor !== 'mission:auto' && actor !== `mission:${missionId}`) {
      throw new Error(`actor_not_mission: ${String(actor)} cannot reject for ${missionId}`);
    }
    return this.#decideBacklog(missionId, itemId, 'reject', actor, reason);
  }

  #decideBacklog(
    missionId: string,
    itemId: string,
    decision: 'adopt' | 'reject',
    actor: MissionActor,
    reason: string | undefined,
  ): BacklogItem {
    const note =
      reason === undefined ? undefined : clip(redactString(reason, this.#deps.redactPatterns));
    const { store, audit } = this.#deps;
    return store.atomic(() => {
      const mission = store.getMission(missionId);
      if (mission === null) throw new Error(`mission_not_found: ${missionId}`);
      if (isTerminal(mission.state)) throw illegal(`${mission.state} is terminal`);
      const item = store.listBacklog(missionId).find((i) => i.id === itemId);
      if (item === undefined) throw new Error(`backlog_item_not_found: ${itemId}`);
      if (item.state !== 'proposed') throw illegal(`item ${itemId} is ${item.state}, not proposed`);
      const announced = store
        .listEvents(missionId)
        .find((e) => e.kind === 'backlog_item' && backlogIdOf(e.payloadJson) === itemId);
      const event = audit.append({
        missionId,
        kind: 'decision',
        actor,
        refStore: 'missions',
        refId: itemId,
        ...(announced !== undefined ? { parentId: announced.id } : {}),
        payload: {
          decision,
          item_id: itemId,
          title: item.title,
          ...(note !== undefined && note !== '' ? { reason: note } : {}),
        },
      });
      const moved = store.setBacklogState(
        itemId,
        decision === 'adopt' ? 'adopted' : 'rejected',
        event.id,
      );
      if (moved === null) throw new Error(`backlog_item_not_found: ${itemId}`);
      return moved;
    });
  }

  /**
   * Claims an `adopted` item of an `active` mission for a goal: `adopted` to `in_goal` in one
   * transaction, so of two processes that reach the same item exactly one gets it back and the
   * other gets `null` and creates nothing (the store's `BEGIN IMMEDIATE`, `act-backlog.test.ts`
   * "two handles"). A claim never linked to a goal (a crash between claim and link) is claimable
   * again once its `updated_at` is before `reclaimBefore`; the goal port's `create` dedupes on
   * `backlogItemId`, so that retry cannot make a second goal.
   */
  claimBacklogForGoal(
    missionId: string,
    itemId: string,
    opts: { reclaimBefore: string },
  ): BacklogItem | null {
    const { store } = this.#deps;
    return store.atomic(() => {
      if (store.getMission(missionId)?.state !== 'active') return null;
      const item = store.listBacklog(missionId).find((i) => i.id === itemId);
      if (item === undefined) return null;
      const stale =
        item.state === 'in_goal' && item.goalId === null && item.updatedAt < opts.reclaimBefore;
      return item.state === 'adopted' || stale ? store.setBacklogState(itemId, 'in_goal') : null;
    });
  }

  /**
   * Stores the goal on a claimed item and appends the `goal` event (child of the item's decision),
   * together. Null when the item is not an unlinked `in_goal` one (idempotent for the same goal).
   * `goal_id` is UNIQUE, so one goal never serves two items.
   */
  linkBacklogGoal(
    missionId: string,
    itemId: string,
    goalId: string,
    actor: MissionActor,
  ): BacklogItem | null {
    const { store, audit } = this.#deps;
    return store.atomic(() => {
      const item = store.listBacklog(missionId).find((i) => i.id === itemId);
      if (item === undefined || item.state !== 'in_goal') return null;
      if (item.goalId !== null) return item.goalId === goalId ? item : null;
      audit.append({
        missionId,
        kind: 'goal',
        actor,
        refStore: 'goals',
        refId: goalId,
        ...(item.decisionEventId !== null ? { parentId: item.decisionEventId } : {}),
        payload: { code: 'goal_created', item_id: itemId, title: item.title, goal_id: goalId },
      });
      return store.setBacklogState(itemId, 'in_goal', undefined, goalId);
    });
  }

  /** Parks ONE item for an owner question (`adopted`/`in_goal` to `parked`); mission actors only. Pinned by `questions.test.ts`, "a question parks one goal and others continue". */
  parkBacklogForQuestion(id: string, itemId: string, actor: MissionActor): BacklogItem | null {
    if (actor !== 'mission:auto' && actor !== `mission:${id}`) {
      throw new Error(`actor_not_mission: ${String(actor)} cannot park for ${id}`);
    }
    return parkItem(this.#deps.store, id, itemId);
  }

  /** `parked` back to `adopted` after the owner's answer; owner actors only. Pinned by `questions.test.ts`, "approving resumes the item". */
  resumeParkedBacklog(missionId: string, itemId: string, actor: MissionActor): BacklogItem | null {
    if (!isOwnerActor({ id: actor })) throw ownerRequired('only an owner actor can resume an item');
    return this.settleParkedBacklog(missionId, itemId, 'adopted', actor);
  }

  /** Ends a question's park: `parked` to `adopted` or `failed`; owner or `mission:auto` only. Pinned by `questions.test.ts`, `mission-yolo-never-waits.test.ts`. */
  settleParkedBacklog(
    missionId: string,
    itemId: string,
    to: Extract<BacklogItem['state'], 'adopted' | 'failed'>,
    actor: MissionActor,
  ): BacklogItem | null {
    return settleParkedItem(this.#deps.store, missionId, itemId, to, actor);
  }

  /** Gives a claim back (`in_goal` with no goal to `adopted`), after the goal port refused. Null otherwise. */
  releaseBacklogClaim(missionId: string, itemId: string): BacklogItem | null {
    const { store } = this.#deps;
    return store.atomic(() => {
      const item = store.listBacklog(missionId).find((i) => i.id === itemId);
      return item?.state === 'in_goal' && item.goalId === null
        ? store.setBacklogState(itemId, 'adopted')
        : null;
    });
  }

  /**
   * The ONE writer of a backlog item's end state from its goal's end (`createOnGoalEnded`): `in_goal`
   * to `done`, `failed` or `parked`, with a `goal` event. Null when no item has this goal or it is
   * no longer `in_goal`, so a repeated call writes nothing. Pinned by `act-backlog.test.ts`.
   */
  settleBacklogForGoal(
    goalId: string,
    to: Extract<BacklogItem['state'], 'done' | 'failed' | 'parked'>,
    detail: { status: string; verificationLevel: string | null },
  ): BacklogItem | null {
    const { store, audit } = this.#deps;
    return store.atomic(() => {
      const item = store.findBacklogByGoalId(goalId);
      if (item === null || item.state !== 'in_goal') return null;
      audit.append({
        missionId: item.missionId,
        kind: 'goal',
        actor: 'system',
        refStore: 'goals',
        refId: goalId,
        ...(item.decisionEventId !== null ? { parentId: item.decisionEventId } : {}),
        payload: {
          code: 'goal_ended',
          item_id: item.id,
          goal_id: goalId,
          status: detail.status,
          verification_level: detail.verificationLevel,
          item_state: to,
        },
      });
      return store.setBacklogState(item.id, to);
    });
  }

  /** Moves a mission's state, level, mode or reasons. Throws `mission_not_found` or `illegal_transition`. */
  transition(
    missionId: string,
    change: MissionChange,
    actor: MissionActor,
    extra: Record<string, unknown> = {},
  ): Mission {
    return this.#commit(missionId, change, actor, extra, {});
  }

  /**
   * The charter save path: sets the charter-owned columns, level and mode (which may RAISE them)
   * and optionally resumes, in one update. A raise (against the current row), a personality change
   * or a resume needs an owner actor wherever `commit` says so, whoever the caller is. The machine
   * appends `grant_changed` or `fyi`, `level_changed`, `mode_changed` and `state_changed`; the
   * caller appends only its own `fyi` context.
   */
  #applyCharter(missionId: string, input: ApplyCharterInput): Mission {
    const change: MissionChange = {
      level: input.level,
      mode: input.mode,
      ...(input.resume === true ? { state: 'active' as const } : {}),
      ...(input.maxActive !== undefined ? { maxActive: input.maxActive } : {}),
    };
    return this.#commit(missionId, change, input.actor, {}, { raise: true, input });
  }

  #commit(
    missionId: string,
    rawChange: MissionChange,
    actor: MissionActor,
    rawExtra: Record<string, unknown>,
    opts: { raise?: boolean; input?: ApplyCharterInput },
  ): Mission {
    const { store } = this.#deps;
    const checked = validateChange(
      rawChange,
      rawExtra,
      actor,
      this.#deps.redactPatterns,
      opts.input,
    );
    return store.atomic(() => this.#decide(missionId, checked.change, actor, checked.extra, opts));
  }

  /** The body of one commit; runs inside `store.atomic`, so a throw rolls back every event it appended. */
  #decide(
    missionId: string,
    change: MissionChange,
    actor: MissionActor,
    extra: Record<string, unknown>,
    opts: { raise?: boolean; input?: ApplyCharterInput },
  ): Mission {
    const { store, audit } = this.#deps;
    const columns = opts.input?.columns;
    const mission = store.getMission(missionId);
    if (mission === null) throw new Error(`mission_not_found: ${missionId}`);
    if (isTerminal(mission.state)) throw illegal(`${mission.state} is terminal`);
    if (opts.input !== undefined && opts.input.expectedRowSha !== mission.charterSha256) {
      throw conflict(`"${missionId}" changed since the save read it`);
    }
    const owner = isOwnerActor({ id: actor });
    const to = change.state ?? mission.state;
    const moves = to !== mission.state;
    if (moves) this.#checkMove(mission.state, to, actor);
    if (
      moves &&
      to === 'active' &&
      change.maxActive !== undefined &&
      store.listMissions({ state: 'active' }).length >= change.maxActive
    ) {
      throw new Error(
        `max_concurrent_reached: ${change.maxActive} missions are already active (missions.maxConcurrent)`,
      );
    }
    if (mission.state === 'draft' && to === 'active') {
      if (change.expectedCharterSha256 !== mission.charterSha256) {
        throw conflict('activating a draft needs expectedCharterSha256 equal to the row');
      }
    }
    if (columns !== undefined && columns.personalityId !== mission.personalityId && !owner) {
      throw ownerRequired('only an owner actor can move a mission to another personality');
    }

    const levelMoves = change.level !== undefined && change.level !== mission.level;
    const modeMoves = change.mode !== undefined && change.mode !== mission.mode;
    const raisesLevel = levelMoves && (change.level ?? 0) > mission.level;
    const raisesMode = modeMoves && change.mode === 'yolo';
    if ((raisesLevel || raisesMode) && opts.raise !== true) {
      throw illegal(
        raisesLevel
          ? `level ${mission.level} to ${change.level} is a raise; only a charter save raises`
          : 'standard to yolo is a raise; only a charter save raises',
      );
    }
    if ((raisesLevel || raisesMode) && !owner) {
      throw ownerRequired('only an owner actor can raise the level or move standard to yolo');
    }

    // Pause reason: set when paused, cleared on leaving paused.
    const wasPaused = mission.state === 'paused';
    const canLeave = mayLeave(mission.pausedReasonCode, actor);
    if (wasPaused && to === 'active' && !canLeave) {
      throw ownerRequired(`"${mission.pausedReasonCode}" is resumed by an owner actor`);
    }
    // Any reason-only change (a new code, a rewritten message, a clear) is leaving that reason.
    if (wasPaused && to === 'paused' && change.pausedReason !== undefined && !canLeave) {
      throw ownerRequired(`"${mission.pausedReasonCode}" is changed by an owner actor`);
    }
    let pausedCode = mission.pausedReasonCode;
    let pausedMsg = mission.pausedReason;
    if (to !== 'paused') {
      if (change.pausedReason) throw illegal('a pause reason needs the paused state');
      pausedCode = null;
      pausedMsg = null;
    } else if (moves && !change.pausedReason) {
      throw new Error('reason_required: pausing needs a pause reason');
    } else if (change.pausedReason !== undefined) {
      pausedCode = change.pausedReason?.code ?? null;
      pausedMsg = change.pausedReason?.message ?? null;
    }
    // Stop reason: only with stopped or ended, and only in the move that enters it.
    let stopCode = mission.stopReasonCode;
    let stopMsg = mission.stopReason;
    if (change.stopReason !== undefined) {
      if (change.stopReason !== null && !isTerminal(to)) {
        throw illegal('a stop reason needs the stopped or ended state');
      }
      stopCode = change.stopReason?.code ?? null;
      stopMsg = change.stopReason?.message ?? null;
    }

    const pauseChanged =
      pausedCode !== mission.pausedReasonCode || pausedMsg !== mission.pausedReason;
    const stopChanged = stopCode !== mission.stopReasonCode || stopMsg !== mission.stopReason;
    const shaMoves = columns !== undefined && columns.charterSha256 !== mission.charterSha256;
    const personalityMoves =
      columns !== undefined && columns.personalityId !== mission.personalityId;
    const titleMoves = columns !== undefined && columns.title !== mission.title;
    const grantMoves =
      columns?.grantVersion !== undefined && columns.grantVersion !== mission.grantVersion;
    const patch: Parameters<MissionStore['updateMission']>[1] = {
      ...(shaMoves ? { charterSha256: columns.charterSha256 } : {}),
      ...(personalityMoves ? { personalityId: columns.personalityId } : {}),
      ...(titleMoves ? { title: columns.title } : {}),
      ...(grantMoves ? { grantVersion: columns.grantVersion } : {}),
      ...(moves ? { state: to } : {}),
      ...(levelMoves ? { level: change.level } : {}),
      ...(modeMoves ? { mode: change.mode } : {}),
      ...(pauseChanged ? { pausedReason: pausedMsg, pausedReasonCode: pausedCode } : {}),
      ...(stopChanged ? { stopReason: stopMsg, stopReasonCode: stopCode } : {}),
    };
    if (Object.keys(patch).length === 0) return mission;

    // The machine's keys first, caller data nested under `context`.
    const emit = (kind: MissionEventKind, payload: Record<string, unknown>) =>
      audit.append({
        missionId,
        kind,
        actor,
        payload: { ...payload, ...(Object.keys(extra).length > 0 ? { context: extra } : {}) },
      });
    if (columns !== undefined && (shaMoves || personalityMoves || titleMoves || grantMoves)) {
      const hashes = opts.input?.grantHashes;
      emit(grantMoves ? 'grant_changed' : 'fyi', {
        ...(grantMoves ? { from: hashes?.from ?? null, to: hashes?.to ?? null } : {}),
        charter_changed: true,
        charter_sha256: { from: mission.charterSha256, to: columns.charterSha256 },
        personality: { from: mission.personalityId, to: columns.personalityId },
        grant_version: {
          from: mission.grantVersion,
          to: columns.grantVersion ?? mission.grantVersion,
        },
      });
    }
    if (levelMoves) emit('level_changed', { from: mission.level, to: change.level });
    if (modeMoves) emit('mode_changed', { from: mission.mode, to: change.mode });
    if (moves || pauseChanged || stopChanged) {
      emit('state_changed', {
        state: { from: mission.state, to },
        // The activation sha: the charter the owner signed. `MissionVersions.advance` locks v0 only
        // while the row still carries it (`version-v0-activation.test.ts`).
        ...(mission.state === 'draft' && to === 'active'
          ? { charter_sha256: mission.charterSha256 }
          : {}),
        ...(to === 'paused' ? { paused: true } : {}),
        ...(to === 'paused' && pausedCode !== null ? { reason_code: pausedCode } : {}),
        ...(to === 'paused' && pausedMsg !== null ? { reason: pausedMsg } : {}),
        ...(wasPaused && to !== 'paused' ? { cleared_reason_code: mission.pausedReasonCode } : {}),
        ...(wasPaused && to === 'active' ? { resumed_from: mission.pausedReasonCode } : {}),
        ...(isTerminal(to) && stopCode !== null ? { reason_code: stopCode } : {}),
        ...(isTerminal(to) && stopMsg !== null ? { reason: stopMsg } : {}),
      });
    }
    const updated =
      opts.input === undefined
        ? store.updateMission(missionId, patch)
        : store.updateMission(missionId, patch, { charterSha256: mission.charterSha256 });
    if (updated === null) {
      // A guarded update that matched nothing: the row is still there but its sha moved.
      if (opts.input !== undefined && store.getMission(missionId) !== null) {
        throw conflict(`"${missionId}" changed while the save was applied`);
      }
      throw new Error(`mission_not_found: ${missionId}`);
    }
    return updated;
  }

  #checkMove(from: MissionState, to: MissionState, actor: MissionActor): void {
    if (!MOVES[from].includes(to)) throw illegal(`${from} to ${to}`);
    const owner = isOwnerActor({ id: actor });
    if (from === 'draft' && to === 'active' && !owner) {
      throw illegal('draft to active needs an owner actor');
    }
    if (isTerminal(to) && !owner && actor !== 'system') {
      throw illegal(`${from} to ${to} is for the owner or system`);
    }
  }
}

/**
 * Builds the machine and the charter capability. Hand `charterPort` to `MissionCharterService` and
 * nobody else; hand `machine` to the runner and everything else that moves state.
 */
export function createMissionStateMachine(deps: MissionStateMachineDeps): {
  machine: MissionStateMachine;
  charterPort: MissionCharterPort;
} {
  const machine = new MissionStateMachine(deps);
  if (portOf === undefined) throw new Error('state machine is not initialised');
  return { machine, charterPort: portOf(machine) };
}
