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
}

/**
 * The `VersionVerifierPort` behind `MissionVersions.achieve` (owner decision 3: aggregate). A version
 * passes only when it has plan items and EVERY plan item of it is `done`, its goal is `verified`
 * (`verificationLevel`, with a `verifiedSha`: the sandboxed verifier's stamp, G-MSN-VERIFY) and that
 * commit has LANDED: at level 2 and up it is an ancestor of the default branch of the granted bare
 * repo (`onDefaultBranch`); at level 1 the goal has a `done` `pr_open` ledger row. A rejected, failed
 * or parked plan item, or a mission below level 1, never passes. Enforcer of "achieved only when
 * verified and merged"; pinned by `mission-version-verifier.test.ts`.
 * LIMITATION: the verifier does not re-run the suites on the merged head, so a merge that is clean
 * for git but breaks the integration of two items is not caught here (`limitation_integration`).
 */
export function createVersionVerifier(deps: VersionVerifierDeps): VersionVerifierPort {
  return {
    verify: async ({ missionId, versionId }) => {
      const no = { passed: false, level: 'unverified' } as const;
      const mission = deps.view.getMission(missionId);
      if (mission === null || mission.level < 1) return no;
      const items = deps.view
        .listBacklog(missionId)
        .filter((i) => i.sourceKind === 'plan' && i.versionId === versionId);
      if (items.length === 0) return no;
      const remote = mission.level >= 2 ? await deps.remoteOf(missionId) : undefined;
      for (const item of items) {
        if (item.state !== 'done' || item.goalId === null) return no;
        const goal = deps.goals.get(item.goalId);
        if (goal?.verificationLevel !== 'verified' || !goal.verifiedSha) return no;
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
      return { passed: true, level: 'verified' };
    },
  };
}
