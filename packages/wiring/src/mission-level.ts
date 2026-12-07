import { describeWidening, MAX_AVAILABLE_LEVEL } from '@ethosagent/mission-runner';
import type { Mission, MissionActor, MissionLevel, Storage } from '@ethosagent/types';
import type { MissionsRuntime } from './compose-missions-types';
import { missionErrorOf, readMissionCharterFile } from './mission-surface';

// Promote and demote (plan missions Task 3.4): the owner moves a mission's level one step. One
// function for the CLI (`ethos missions promote|demote`) and the web (`missions.promote|demote`),
// so there is no second path. The chat surface has no such tap.
//
// - Demote is `MissionsRuntime.transition` (the machine may only LOWER a level; it writes
//   `level_changed` with the actor). The charter file is untouched: a row below its charter is a
//   brake, and `MissionCharterService.save` treats the lower of the two as the baseline.
// - Promote is the only way back up: a re-save of the unchanged charter file by an owner actor with
//   `confirmWiden`, which `MissionCharterService.save` applies through the charter port (the
//   machine refuses a raise anywhere else). It refuses `level_unavailable` above
//   `MAX_AVAILABLE_LEVEL`, and `level_above_charter` when the charter file itself asks for no more
//   than the row has: raise it by editing the charter. The constitution's `missions.maxLevel` is
//   enforced by that save (`level_above_ceiling`). It refuses `promote_widens_more_than_level`
//   when `describeWidening` (mission-runner charter.ts) reports anything but the level, so a
//   promote cannot also lift a mode brake (a row at `standard` under a `yolo` charter).
// - Who: only an owner actor; `transition` and `save` refuse anything else (`owner_required`,
//   `isOwnerActor`). The CLI adds `agentShellGuard`.
// Pinned by `__tests__/mission-level.test.ts`.

export type LevelMoveResult =
  | { ok: true; id: string; from: MissionLevel; to: MissionLevel; mission: Mission }
  | { ok: false; code: string; message: string };

export interface LevelMoveDeps {
  runtime: Pick<MissionsRuntime, 'open' | 'transition' | 'save'>;
  storage: Storage;
  dataDir: string;
  /** Test seam for the level cap (`MAX_AVAILABLE_LEVEL`); production code leaves it unset. */
  maxAvailableLevel?: number;
}

const refuse = (code: string, message: string): LevelMoveResult => ({ ok: false, code, message });

export async function moveMissionLevel(
  deps: LevelMoveDeps,
  missionId: string,
  direction: 'promote' | 'demote',
  actor: MissionActor,
): Promise<LevelMoveResult> {
  const { view } = await deps.runtime.open();
  const mission = view.getMission(missionId);
  if (mission === null) return refuse('mission_not_found', `mission "${missionId}" does not exist`);
  const from = mission.level;

  if (direction === 'demote') {
    if (from === 0) return refuse('level_minimum', 'the mission is already at level 0');
    const to = (from - 1) as MissionLevel;
    let moved: Mission | null;
    try {
      moved = await deps.runtime.transition(missionId, { level: to }, actor, {
        level_move: 'demote',
      });
    } catch (err) {
      const coded = missionErrorOf(err);
      if (coded === null) throw err;
      return refuse(coded.code, coded.message);
    }
    if (moved === null) return refuse('missions_busy', 'another Ethos process is writing missions');
    return { ok: true, id: missionId, from, to, mission: moved };
  }

  const to = (from + 1) as MissionLevel;
  if (to > (deps.maxAvailableLevel ?? MAX_AVAILABLE_LEVEL)) {
    return refuse('level_unavailable', `level ${to} is not available in this release`);
  }
  const file = await readMissionCharterFile(deps.storage, deps.dataDir, missionId);
  if (file === null || file.charter === null) {
    return refuse('charter_unparseable', 'the charter file is missing or does not parse');
  }
  if (file.charter.level < to) {
    return refuse(
      'level_above_charter',
      `the charter sets level ${file.charter.level}; edit the charter to ask for level ${to}`,
    );
  }
  if (file.charter.level > to) {
    return refuse(
      'level_unavailable',
      `the charter asks for level ${file.charter.level}, not ${to}`,
    );
  }
  // The same baseline `MissionCharterService.save` uses: the LOWER of the file and the row. A row
  // braked to `standard` under a `yolo` charter would be un-braked by this re-save; a promote moves
  // the level and nothing else. The grant is compared with itself on purpose: `save` widens against
  // the file baseline and refuses a file that changed since this read (`expectedCharterSha256`,
  // charter-service.ts `charter_conflict`), so the grant saved is the grant read here.
  const more = describeWidening(
    {
      level: Math.min(file.charter.level, from) as MissionLevel,
      mode: file.charter.mode === 'standard' || mission.mode === 'standard' ? 'standard' : 'yolo',
      grant: file.charter.grant,
    },
    file.charter,
  ).filter((w) => !w.startsWith('level '));
  if (more.length > 0) {
    return refuse(
      'promote_widens_more_than_level',
      `promote would also widen: ${more.join(', ')}; save the charter yourself to confirm that`,
    );
  }
  const saved = await deps.runtime.save({
    yaml: file.yaml,
    actor: { id: actor },
    confirmWiden: true,
    expectedCharterSha256: mission.charterSha256,
  });
  if (!saved.ok) return refuse(saved.code, saved.message);
  return { ok: true, id: missionId, from, to: saved.mission.level, mission: saved.mission };
}
