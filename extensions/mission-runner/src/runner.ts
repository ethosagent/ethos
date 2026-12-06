import type {
  BacklogItem,
  Constitution,
  Mission,
  MissionActor,
  MissionLevel,
  MissionMode,
  MissionState,
  MissionStore,
} from '@ethosagent/types';
import { type MissionGoalPort, ShadowBridge } from './act/bridge';
import type { MissionCharterService } from './charter-service';
import type { MissionAudit } from './tell/audit';

type RunnerStore = Pick<
  MissionStore,
  'getMission' | 'listMissions' | 'updateMission' | 'listBacklog' | 'listEvents'
>;

export interface MissionRunnerDeps {
  store: RunnerStore;
  /** The single writer of events; the runner never appends to the store itself. */
  audit: Pick<MissionAudit, 'append'>;
  /** `revalidate` is the load-time charter check the tick runs for each active mission. */
  charters: Pick<MissionCharterService, 'revalidate'>;
  /** Read each tick, so the kill switch takes effect at the next tick. */
  constitution: () => Promise<Constitution>;
  goals: MissionGoalPort;
  estimateUsd: (item: BacklogItem) => number;
}

/** What `transition` may change. Every field is optional; unchanged values write no event. */
export interface MissionChange {
  state?: MissionState;
  level?: MissionLevel;
  mode?: MissionMode;
  pausedReason?: string | null;
  stopReason?: string | null;
}

export type TickOutcome = 'paused_disabled' | 'paused_charter' | 'shadow' | 'idle';
export interface TickResult {
  enabled: boolean;
  missions: Array<{ id: string; outcome: TickOutcome }>;
}

export const MISSIONS_DISABLED = 'missions_disabled';

/**
 * The mission tick and the owner of mission state, level and mode (Global constraints, single
 * owners: `transition`). Limitation: the existing `MissionCharterService.save` and `.revalidate`
 * still write state, level and mode to the row directly (Tasks 1.2 and 1.3); folding them into
 * `transition` is a follow-up, so today the rule holds for the runner's own writes only.
 *
 * `tick` (pinned by `runner-tick.test.ts`, `mission-kill-switch.test.ts`, `shadow.test.ts`):
 * - reads `missions.enabled` from the constitution each tick; when it is not `true` every active
 *   mission is paused with reason `missions_disabled` and one audit event, and nothing else runs.
 *   Limitation: re-enabling does not resume them; the owner resumes (Task 1.9).
 * - calls `MissionCharterService.revalidate` for each active mission, which pauses one whose charter
 *   no longer validates; such a mission is skipped for the rest of the tick.
 * - at level 0 runs the shadow bridge, which executes nothing. Levels 1 and up do nothing yet (P2).
 * Limitation: a tick is not re-entrant; the scheduler (Task 1.7) must not overlap ticks.
 */
export class MissionRunner {
  private readonly shadow: ShadowBridge;

  constructor(private readonly deps: MissionRunnerDeps) {
    this.shadow = new ShadowBridge({
      store: deps.store,
      audit: deps.audit,
      estimateUsd: deps.estimateUsd,
      goals: deps.goals,
    });
  }

  async tick(): Promise<TickResult> {
    const { store } = this.deps;
    const enabled = (await this.deps.constitution()).missions?.enabled === true;
    const result: TickResult = { enabled, missions: [] };
    for (const mission of store.listMissions({ state: 'active' })) {
      if (!enabled) {
        this.transition(
          mission.id,
          { state: 'paused', pausedReason: MISSIONS_DISABLED },
          'system',
          { reason: MISSIONS_DISABLED },
        );
        result.missions.push({ id: mission.id, outcome: 'paused_disabled' });
        continue;
      }
      const checked = await this.deps.charters.revalidate(mission.id);
      if (!checked.ok) {
        result.missions.push({ id: mission.id, outcome: 'paused_charter' });
        continue;
      }
      const current = store.getMission(mission.id);
      if (current === null || current.state !== 'active') continue;
      if (current.level === 0) {
        this.shadow.run(current, checked.charter);
        result.missions.push({ id: mission.id, outcome: 'shadow' });
      } else {
        result.missions.push({ id: mission.id, outcome: 'idle' });
      }
    }
    return result;
  }

  /**
   * Moves a mission's state, level or mode. The audit event is appended BEFORE the row changes, so a
   * crash between them leaves the old state and an event, never a new state without one (the same
   * order `MissionCharterService.revalidate` uses). Level and mode changes write `level_changed` and
   * `mode_changed`; a state change writes an `fyi` whose payload carries `paused: true` when the
   * target state is `paused`. Throws `mission_not_found` for an unknown id.
   */
  transition(
    missionId: string,
    change: MissionChange,
    actor: MissionActor,
    extra: Record<string, unknown> = {},
  ): Mission {
    const { store, audit } = this.deps;
    const mission = store.getMission(missionId);
    if (mission === null) throw new Error(`mission_not_found: ${missionId}`);
    if (change.level !== undefined && change.level !== mission.level) {
      audit.append({
        missionId,
        kind: 'level_changed',
        actor,
        payload: { from: mission.level, to: change.level, ...extra },
      });
    }
    if (change.mode !== undefined && change.mode !== mission.mode) {
      audit.append({
        missionId,
        kind: 'mode_changed',
        actor,
        payload: { from: mission.mode, to: change.mode, ...extra },
      });
    }
    if (change.state !== undefined && change.state !== mission.state) {
      audit.append({
        missionId,
        kind: 'fyi',
        actor,
        payload: {
          state: { from: mission.state, to: change.state },
          ...(change.state === 'paused' ? { paused: true } : {}),
          ...extra,
        },
      });
    }
    return store.updateMission(missionId, change) ?? mission;
  }
}
