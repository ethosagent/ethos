import type { VersionVerifierPort } from '@ethosagent/mission-runner';
import type { GitExec } from '@ethosagent/tools-missions';
import type { Goal, MissionStoreNoUpdate } from '@ethosagent/types';
import { onDefaultBranch } from './mission-default-branch';

export interface VersionVerifierDeps {
  view: Pick<MissionStoreNoUpdate, 'getMission' | 'listBacklog' | 'listActions'>;
  goals: { get(id: string): Pick<Goal, 'verificationLevel' | 'verifiedSha'> | null };
  /** `git` for the granted remote (`binding.gitExec`); absent: a level 2+ version never passes. */
  gitExec: GitExec | undefined;
  /** The mission's granted git remote (`MissionActRuntime.gitRemoteOf`). */
  remoteOf(missionId: string): Promise<string | undefined>;
  /**
   * `landableAt` for this goal and sha, with YOLO read now (`compose-missions-think.ts`): the merge gate's own
   * predicate. Absent, a `human`-level goal never counts.
   */
  landable?(i: { missionId: string; goalId: string; sha: string }): boolean | Promise<boolean>;
}

/**
 * The `VersionVerifierPort` behind `MissionVersions.achieve` (owner decision 3: aggregate). A version
 * passes only when it has plan items and EVERY plan item of it is `done`, its goal is `verified`
 * (`verificationLevel`, with a `verifiedSha`: the sandboxed verifier's stamp, G-MSN-VERIFY), or is `human`
 * and `landable` at that sha (`landableAt`), and that commit has LANDED: at level 2 and up it is an
 * ancestor of the default branch of the granted bare repo (`onDefaultBranch`); at level 1 the goal has a
 * `done` `pr_open` ledger row. The level is `verified` only when every goal is; a version that leans on a
 * `human` goal is `human`, which `MissionVersions.achieve` does not accept. A rejected, failed
 * or parked plan item, or a mission below level 1, never passes, except a `rejected` item the caller names in
 * `skipped` (the mission's own YOLO skip, `skippedByMission` in mission-runner retry-item.ts): it is left out. Enforcer of "achieved only when
 * verified and merged"; pinned by `mission-version-verifier.test.ts`.
 * LIMITATION: the verifier does not re-run the suites on the merged head, so a merge that is clean
 * for git but breaks the integration of two items is not caught here (`limitation_integration`).
 */
export function createVersionVerifier(deps: VersionVerifierDeps): VersionVerifierPort {
  return {
    verify: async ({ missionId, versionId, skipped }) => {
      const no = { passed: false, level: 'unverified' } as const;
      const mission = deps.view.getMission(missionId);
      if (mission === null || mission.level < 1) return no;
      // A skipped item counts only while it is still `rejected` (`MissionVersions.#skipped` decides which).
      const left = new Set(skipped ?? []);
      const items = deps.view
        .listBacklog(missionId)
        .filter((i) => i.sourceKind === 'plan' && i.versionId === versionId)
        .filter((i) => !(i.state === 'rejected' && left.has(i.id)));
      if (items.length === 0) return no;
      const remote = mission.level >= 2 ? await deps.remoteOf(missionId) : undefined;
      let allVerified = true;
      for (const item of items) {
        if (item.state !== 'done' || item.goalId === null) return no;
        const goal = deps.goals.get(item.goalId);
        if (!goal?.verifiedSha) return no;
        if (goal.verificationLevel !== 'verified') {
          // A `human` goal counts only through `landableAt` at its own sha (a person's accept, or the
          // mission's YOLO accept under the full rule); the version is then `human`, not `verified`.
          const ok =
            goal.verificationLevel === 'human' &&
            (await deps.landable?.({ missionId, goalId: item.goalId, sha: goal.verifiedSha })) ===
              true;
          if (!ok) return no;
          allVerified = false;
        }
        if (mission.level >= 2) {
          if (deps.gitExec === undefined || remote === undefined) return no;
          if (!(await onDefaultBranch(deps.gitExec, missionId, remote, goal.verifiedSha)))
            return no;
        } else {
          const goalId = item.goalId;
          const opened = deps.view
            .listActions(missionId)
            .some((a) => a.actionClass === 'pr_open' && a.state === 'done' && a.goalId === goalId);
          if (!opened) return no;
        }
      }
      return { passed: true, level: allVerified ? 'verified' : 'human' };
    },
  };
}
