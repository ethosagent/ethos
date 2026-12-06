import type {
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
import { isOwnerActor } from './actor';
import type { MissionAudit } from './tell/audit';

type MachineStore = Pick<MissionStore, 'getMission' | 'updateMission'>;

export interface MissionStateMachineDeps {
  store: MachineStore;
  /** The single writer of events; the machine never appends to the store itself. */
  audit: Pick<MissionAudit, 'append'>;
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
  level?: MissionLevel;
  mode?: MissionMode;
  pausedReason?: PauseReason | null;
  stopReason?: StopReason | null;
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
  level: MissionLevel;
  mode: MissionMode;
  /** Move a `paused` mission back to `active` in the same update (the charter save resolved the pause). */
  resume?: boolean;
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

const illegal = (why: string): Error => new Error(`illegal_transition: ${why}`);
const ownerRequired = (why: string): Error => new Error(`owner_required: ${why}`);

/**
 * Pause codes from strongest to weakest. A code may only be replaced by a stronger or equal one
 * unless the actor could resume the current code (`mayLeave`). Typed `Record`, so a new
 * `MissionPauseCode` fails to compile until it is ranked. Also the runtime set of valid codes.
 */
const PAUSE_STRENGTH: Record<MissionPauseCode, number> = {
  owner_paused: 4,
  reassign_pending: 3,
  charter_changed_outside_service: 2,
  charter_row_mismatch: 2,
  charter_invalid: 2,
  yolo_not_allowed: 2,
  missions_disabled: 1,
};
const STOP_CODES: Record<MissionStopCode, true> = {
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

function validateChange(change: MissionChange, extra: Record<string, unknown>): void {
  if (
    change.level !== undefined &&
    !(Number.isInteger(change.level) && change.level >= 0 && change.level <= 4)
  ) {
    throw new Error(`invalid_level: ${String(change.level)}`);
  }
  if (change.mode !== undefined && change.mode !== 'standard' && change.mode !== 'yolo') {
    throw new Error(`invalid_mode: ${String(change.mode)}`);
  }
  const pause = change.pausedReason;
  if (pause && !Object.hasOwn(PAUSE_STRENGTH, pause.code)) {
    throw new Error(`invalid_reason_code: pause code "${String(pause.code)}"`);
  }
  const stop = change.stopReason;
  if (stop && !Object.hasOwn(STOP_CODES, stop.code)) {
    throw new Error(`invalid_reason_code: stop code "${String(stop.code)}"`);
  }
  const reserved = RESERVED_EXTRA.filter((k) => Object.hasOwn(extra, k));
  if (reserved.length > 0) throw new Error(`invalid_extra: reserved keys ${reserved.join(', ')}`);
  if (Buffer.byteLength(JSON.stringify(extra), 'utf8') > MAX_EXTRA_BYTES) {
    throw new Error(`invalid_extra: more than ${MAX_EXTRA_BYTES} bytes`);
  }
}

/**
 * The single owner of mission state, level, mode and the pause and stop reasons (Global
 * constraints, single owners). It is the ONLY code in `extensions/mission-runner/src` that calls
 * `MissionStore.updateMission`; `single-owner.test.ts` scans for that identifier.
 * ALL actor and raise rules live in `commit`; the charter service's checks are a second layer.
 *
 * - Table: `stopped` and `ended` are terminal and immutable (no state, level, mode or reason
 *   change, `state-machine-hardening.test.ts`); `draft` to `active` needs an owner actor
 *   (`isOwnerActor`); `active` and `paused` move to each other; stopping or ending is for the
 *   owner or `system`. An illegal move throws `illegal_transition` and writes nothing.
 * - Raises: `transition` may only LOWER the level or move `yolo` to `standard`. `applyCharter`
 *   may raise, but ONLY for an owner actor, compared with the CURRENT ROW (the row may sit below
 *   the charter after a system demote): else `owner_required` and nothing is written.
 * - Resume: leaving `paused` depends on the stored code. `missions_disabled` is resumed by
 *   `system` or an owner; every other code needs an owner actor (`mayLeave`). A reason-only change
 *   may only replace a code with a stronger or equal one (`PAUSE_STRENGTH`), unless the actor could
 *   resume the current code; clearing the reason needs that actor too. Codes are validated at
 *   run time against `PAUSE_STRENGTH` and `STOP_CODES`.
 * - Validation (level 0..4 integer, mode, codes, `extra`) runs BEFORE any event is appended.
 * - Every change is ONE `updateMission` call, made AFTER its audit events are appended, so a crash
 *   between them leaves the old row and an event, never a new row without one. Events: `level_changed`
 *   and `mode_changed` whenever the row's level or mode changes (so no raise is ever eventless), and
 *   `state_changed` (a state move, or a pause or stop reason that changed with the state unchanged).
 *   The machine's keys come first; caller data is nested under `context`, capped at
 *   `MAX_EXTRA_BYTES`, and may not use `RESERVED_EXTRA` keys.
 * Limitation: the read, the event and the write are not one SQL transaction, and the machine is not
 * safe across processes; Task 1.7 owns cross-process exclusion. That an actor id is genuine is the
 * calling surface's job (`actor.ts`).
 */
export class MissionStateMachine {
  constructor(private readonly deps: MissionStateMachineDeps) {}

  /** Moves a mission's state, level, mode or reasons. Throws `mission_not_found` or `illegal_transition`. */
  transition(
    missionId: string,
    change: MissionChange,
    actor: MissionActor,
    extra: Record<string, unknown> = {},
  ): Mission {
    return this.commit(missionId, change, actor, extra, {});
  }

  /**
   * The charter save path: sets the charter-owned columns, level and mode (which may RAISE them)
   * and optionally resumes, in one update. A raise (against the current row) or a resume needs an
   * owner actor wherever `commit` says so, whoever the caller is. The caller appends `grant_changed`
   * and `fyi` events; the machine appends `level_changed`, `mode_changed` and `state_changed`.
   */
  applyCharter(missionId: string, input: ApplyCharterInput): Mission {
    const change: MissionChange = {
      level: input.level,
      mode: input.mode,
      ...(input.resume === true ? { state: 'active' as const } : {}),
    };
    return this.commit(missionId, change, input.actor, {}, { raise: true, columns: input.columns });
  }

  private commit(
    missionId: string,
    change: MissionChange,
    actor: MissionActor,
    extra: Record<string, unknown>,
    opts: { raise?: boolean; columns?: CharterColumns },
  ): Mission {
    const { store, audit } = this.deps;
    validateChange(change, extra);
    const mission = store.getMission(missionId);
    if (mission === null) throw new Error(`mission_not_found: ${missionId}`);
    if (isTerminal(mission.state)) throw illegal(`${mission.state} is terminal`);
    const to = change.state ?? mission.state;
    const moves = to !== mission.state;
    if (moves) this.checkMove(mission.state, to, actor);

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
    if ((raisesLevel || raisesMode) && !isOwnerActor({ id: actor })) {
      throw ownerRequired('only an owner actor can raise the level or move standard to yolo');
    }

    // Pause reason: set when paused, cleared on leaving paused.
    const wasPaused = mission.state === 'paused';
    const canLeave = mayLeave(mission.pausedReasonCode, actor);
    if (wasPaused && to === 'active' && !canLeave) {
      throw ownerRequired(`"${mission.pausedReasonCode}" is resumed by an owner actor`);
    }
    if (wasPaused && to === 'paused' && change.pausedReason !== undefined && !canLeave) {
      const next = change.pausedReason;
      const current = mission.pausedReasonCode;
      const weaker =
        next === null ||
        current === null ||
        (PAUSE_STRENGTH[next.code] ?? 0) < (PAUSE_STRENGTH[current] ?? 0);
      if (weaker) throw ownerRequired(`"${current}" cannot be weakened or cleared by this actor`);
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
    const patch: Parameters<MissionStore['updateMission']>[1] = {
      ...opts.columns,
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
    if (levelMoves) emit('level_changed', { from: mission.level, to: change.level });
    if (modeMoves) emit('mode_changed', { from: mission.mode, to: change.mode });
    if (moves || pauseChanged || stopChanged) {
      emit('state_changed', {
        state: { from: mission.state, to },
        ...(to === 'paused' ? { paused: true } : {}),
        ...(to === 'paused' && pausedCode !== null ? { reason_code: pausedCode } : {}),
        ...(to === 'paused' && pausedMsg !== null ? { reason: pausedMsg } : {}),
        ...(wasPaused && to !== 'paused' ? { cleared_reason_code: mission.pausedReasonCode } : {}),
        ...(wasPaused && to === 'active' ? { resumed_from: mission.pausedReasonCode } : {}),
        ...(isTerminal(to) && stopCode !== null ? { reason_code: stopCode } : {}),
        ...(isTerminal(to) && stopMsg !== null ? { reason: stopMsg } : {}),
      });
    }
    const updated = store.updateMission(missionId, patch);
    if (updated === null) throw new Error(`mission_not_found: ${missionId}`);
    return updated;
  }

  private checkMove(from: MissionState, to: MissionState, actor: MissionActor): void {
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
