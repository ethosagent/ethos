import { isVersionVerifyItem, type VersionVerifierPort } from '@ethosagent/mission-runner';
import type { GitExec } from '@ethosagent/tools-missions';
import type { BacklogItem, Goal, MissionStoreNoUpdate } from '@ethosagent/types';
import { isAncestorOf, onDefaultBranch } from './mission-default-branch';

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
 * The `VersionVerifierPort` behind `MissionVersions.achieve` (owner decision 3: aggregate; plan C2: integration).
 * A version passes only when its plan items are its build items plus its ONE verify item (`isVersionVerifyItem`,
 * written last by `MissionPlanner`), there is at least one build item, and EVERY one of them is `done` with a
 * goal that is `verified` with a `verifiedSha` (the sandboxed verifier's stamp, G-MSN-VERIFY), or `human` and
 * `landable` at that sha (`landableAt`: a person's accept, or the mission's YOLO accept), and whose commit has
 * LANDED: at level 2 and up an ancestor of the default branch of the granted bare repo (`onDefaultBranch`); at
 * level 1 a `done` `pr_open` ledger row of the goal. At level 2 and up every build item's commit must also be an
 * ancestor of the verify goal's (`isAncestorOf`): the verify goal's checks ran on the integrated head that
 * holds every item's work. The level is the verify goal's: `verified` when it converged `verified`, even if
 * build goals were `human` (a YOLO accept; in standard mode a `human` build goal still needs a person's accept
 * through `landable`); `human` otherwise, which `MissionVersions.achieve` does not accept. A rejected, failed or
 * parked plan item, a version with no verify item, or a mission below level 1, never passes, except a `rejected`
 * build item the caller names in `skipped` (the mission's own YOLO skip, `skippedByMission` in mission-runner
 * retry-item.ts): it is left out. Enforcer of "achieved only when verified, merged and integrated"; pinned by
 * `mission-version-verifier.test.ts`.
 * LIMITATION: at level 1 nothing merges, so the integration proof is not made there: each item is proved on
 * its own PR and the verify goal on its own (`limitation_integration_l1`).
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
      const verifyItems = items.filter(isVersionVerifyItem);
      const builds = items.filter((i) => !isVersionVerifyItem(i));
      const [verifyItem] = verifyItems;
      if (verifyItem === undefined || verifyItems.length > 1 || builds.length === 0) return no;
      const remote = mission.level >= 2 ? await deps.remoteOf(missionId) : undefined;
      if (mission.level >= 2 && (deps.gitExec === undefined || remote === undefined)) return no;

      /** The item's checked commit and level when it is done, counts, and landed; else null. */
      const proved = async (
        item: BacklogItem,
      ): Promise<{ sha: string; level: 'verified' | 'human' } | null> => {
        if (item.state !== 'done' || item.goalId === null) return null;
        const goalId = item.goalId;
        const goal = deps.goals.get(goalId);
        const sha = goal?.verifiedSha;
        if (!sha) return null;
        let level: 'verified' | 'human' = 'verified';
        if (goal.verificationLevel !== 'verified') {
          const ok =
            goal.verificationLevel === 'human' &&
            (await deps.landable?.({ missionId, goalId, sha })) === true;
          if (!ok) return null;
          level = 'human';
        }
        if (deps.gitExec !== undefined && remote !== undefined) {
          if (!(await onDefaultBranch(deps.gitExec, missionId, remote, sha))) return null;
        } else {
          const opened = deps.view
            .listActions(missionId)
            .some((a) => a.actionClass === 'pr_open' && a.state === 'done' && a.goalId === goalId);
          if (!opened) return null;
        }
        return { sha, level };
      };

      const verify = await proved(verifyItem);
      if (verify === null) return no;
      for (const item of builds) {
        const build = await proved(item);
        if (build === null) return no;
        // The integration proof: the verify goal's checks ran on a head that holds this item's work.
        if (deps.gitExec !== undefined && remote !== undefined) {
          if (!(await isAncestorOf(deps.gitExec, missionId, remote, build.sha, verify.sha))) {
            return no;
          }
        }
      }
      return { passed: true, level: verify.level };
    },
  };
}
