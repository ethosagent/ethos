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

/**
 * The single owner of mission state, level, mode and the pause and stop reasons (Global
 * constraints, single owners). It is the ONLY code in `extensions/mission-runner/src` that calls
 * `MissionStore.updateMission`; `single-owner.test.ts` greps for that.
 *
 * - Table: `stopped` and `ended` are terminal; `draft` to `active` needs an owner actor
 *   (`isOwnerActor`); `active` and `paused` move to each other; stopping or ending is for the
 *   owner or `system`. An illegal move throws `illegal_transition` and writes nothing
 *   (`state-machine.test.ts`).
 * - `transition` may only LOWER the level or move `yolo` to `standard`. A raise throws; the one path
 *   that raises is `applyCharter`, which only `MissionCharterService.save` calls, after its owner and
 *   widening checks (`single-owner.test.ts`, "applyCharter is called only by the charter service").
 * - Every change is ONE `updateMission` call, made AFTER its audit events are appended, so a crash
 *   between them leaves the old row and an event, never a new row without one. Events: `level_changed`,
 *   `mode_changed`, and `state_changed` (a state move, or a pause or stop reason that changed with
 *   the state unchanged). `extra` is spread BEFORE the machine's own keys so a caller cannot forge
 *   `from` or `to` (`state-machine.test.ts`).
 * Limitation: the read, the event and the write are not one SQL transaction, and the machine is not
 * safe across processes; Task 1.7 owns cross-process exclusion.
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
   * and optionally resumes, in one update. The caller has already checked the owner and widening
   * rules and has appended its own audit events, including `level_changed` and `mode_changed`.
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
    const mission = store.getMission(missionId);
    if (mission === null) throw new Error(`mission_not_found: ${missionId}`);
    const to = change.state ?? mission.state;
    const moves = to !== mission.state;
    if (moves) this.checkMove(mission.state, to, actor);
    else if (isTerminal(mission.state) && opts.columns !== undefined) {
      throw illegal(`${mission.state} is terminal`);
    }

    const levelMoves = change.level !== undefined && change.level !== mission.level;
    const modeMoves = change.mode !== undefined && change.mode !== mission.mode;
    if (opts.raise !== true) {
      if (levelMoves && (change.level ?? 0) > mission.level) {
        throw illegal(
          `level ${mission.level} to ${change.level} is a raise; only a charter save raises`,
        );
      }
      if (modeMoves && change.mode === 'yolo') {
        throw illegal('standard to yolo is a raise; only a charter save raises');
      }
    }

    // Pause reason: set when paused, cleared on leaving paused.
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
    // Stop reason: only with stopped or ended.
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

    const emit = (kind: MissionEventKind, payload: Record<string, unknown>) =>
      audit.append({ missionId, kind, actor, payload: { ...extra, ...payload } });
    // A charter save appends its own level and mode events (it compares against the charter file).
    const own = opts.columns === undefined;
    if (levelMoves && own) emit('level_changed', { from: mission.level, to: change.level });
    if (modeMoves && own) emit('mode_changed', { from: mission.mode, to: change.mode });
    if (moves || pauseChanged || stopChanged) {
      emit('state_changed', {
        state: { from: mission.state, to },
        ...(to === 'paused' ? { paused: true } : {}),
        ...(to === 'paused' && pausedCode !== null ? { reason_code: pausedCode } : {}),
        ...(to === 'paused' && pausedMsg !== null ? { reason: pausedMsg } : {}),
        ...(mission.state === 'paused' && to !== 'paused'
          ? { cleared_reason_code: mission.pausedReasonCode }
          : {}),
        ...(isTerminal(to) && stopCode !== null ? { reason_code: stopCode } : {}),
        ...(isTerminal(to) && stopMsg !== null ? { reason: stopMsg } : {}),
      });
    }
    return store.updateMission(missionId, patch) ?? mission;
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
