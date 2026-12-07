import type {
  Constitution,
  Mission,
  MissionCharter,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { charterToday, checkCharterAgainstConstitution } from '../charter';
import type { MissionCharterService } from '../charter-service';
import type { PostureResult } from './posture';

export type { PostureResult } from './posture';

export type GuardResult =
  | { ok: true; mission: Mission; charter: MissionCharter }
  | { ok: false; code: string; reasons?: string[] };

export interface MissionActGuardDeps {
  store: Pick<MissionStoreNoUpdate, 'getMission'>;
  /** `load` returns the charter only when the file parses and its SHA-256 is the row's. */
  charters: Pick<MissionCharterService, 'load'>;
  /** Read fresh on every check: the kill switch and the level ceiling take effect on the next call. */
  constitution: () => Promise<Constitution>;
  defaultSandboxProvider?: () => Promise<string | undefined>;
  /**
   * Is the mission's box what its level needs (`createMissionPosture` over `assertMissionPosture`,
   * `act/posture.ts`)? Absent means no posture check is wired, so every mission at level 1 or above
   * fails `posture_unchecked` (`mission-act-guard.test.ts`); a port that throws fails
   * `posture_unknown` (fail closed; 'a posture port that throws refuses posture_unknown' in
   * `mission-posture.test.ts`).
   */
  posture?: (mission: Mission, charter: MissionCharter) => Promise<PostureResult>;
  /**
   * Called with the mission id after a refusal that a locked revalidate should look at (the charter
   * changed, stopped validating, ended, or the posture failed). The guard never writes: the owner of
   * this port schedules `revalidate` under the mission write lock. Must not throw.
   */
  onStale?: (missionId: string, code: string) => void;
  now?: () => Date;
  timeZone?: () => string;
  /** Test seam for the level cap; production code leaves it unset. */
  maxAvailableLevel?: number;
}

/**
 * The one answer to "may this mission act right now?" for every entry point that runs Act work
 * outside the tick (plan D-P2-2). Read only: it reads the constitution (kill switch, level
 * ceiling), the row (state `active`), the charter through `MissionCharterService.load` (SHA-256 equal
 * to the row's), `checkCharterAgainstConstitution`, `stop.ends_on` in the charter's zone, and the
 * posture port. It returns a refusal code instead of pausing: a hook must not take the write lock.
 *
 * Callers (the refusal is only as wide as this list): `createMissionGrantGate` (every mission tool
 * call, this task). Later tasks add `MissionAutoDecider.answer` (2.3), the ACP gate (2.4), the
 * ship step and the goal-attempt wrapper (2.5), and `MissionActionLedger.undo` (2.2/2.5).
 * Enforcer of "a mission goal acts only while its mission is active, enabled, unexpired and validly
 * chartered": `MissionActGuard.check`; pinned by `mission-act-guard.test.ts`.
 */
export class MissionActGuard {
  readonly #deps: MissionActGuardDeps;

  constructor(deps: MissionActGuardDeps) {
    this.#deps = deps;
  }

  async check(missionId: string): Promise<GuardResult> {
    const d = this.#deps;
    const stale = (code: string, reasons?: string[]): GuardResult => {
      d.onStale?.(missionId, code);
      return { ok: false, code, ...(reasons ? { reasons } : {}) };
    };
    const constitution = await d.constitution();
    if (constitution.missions?.enabled !== true) {
      // Tell the owner only about a mission that exists; an unknown id has nothing to revalidate.
      // Limitation: this fires on EVERY refused call while missions are off; the `onStale` owner
      // must dedupe (it schedules one locked revalidate per mission).
      if (d.store.getMission(missionId) !== null) d.onStale?.(missionId, 'missions_disabled');
      return { ok: false, code: 'missions_disabled' };
    }
    const mission = d.store.getMission(missionId);
    if (mission === null) return { ok: false, code: 'mission_not_found' };
    if (mission.state !== 'active') return { ok: false, code: `mission_${mission.state}` };
    const charter = await d.charters.load(missionId);
    if (charter === null) return stale('charter_changed');
    const issues = checkCharterAgainstConstitution(charter, constitution, {
      defaultSandboxProvider: await d.defaultSandboxProvider?.(),
      maxAvailableLevel: d.maxAvailableLevel,
    });
    if (issues.length > 0)
      return stale(
        'charter_invalid',
        issues.map((i) => i.code),
      );
    if (mission.level > charter.level || (mission.mode === 'yolo' && charter.mode === 'standard')) {
      return stale('charter_row_mismatch');
    }
    const hostZone = d.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (charterToday(charter, (d.now ?? (() => new Date()))(), hostZone) > charter.stop.ends_on) {
      return stale('mission_expired');
    }
    if (mission.level >= 1) {
      if (d.posture === undefined) return stale('posture_unchecked');
      let posture: PostureResult;
      try {
        posture = await d.posture(mission, charter);
      } catch {
        posture = { ok: false, code: 'posture_unknown' };
      }
      if (!posture.ok) return stale(posture.code);
    }
    return { ok: true, mission, charter };
  }
}
