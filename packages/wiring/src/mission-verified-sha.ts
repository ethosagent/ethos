import type { GoalVerifierPort } from '@ethosagent/goal-runner';
import type { GitExec, PrMergeDeps } from '@ethosagent/tools-missions';
import type { Goal } from '@ethosagent/types';

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The default `verificationOf` of `pr_merge` / `git_merge`: the goal's level and the commit it was
 * verified at (`Goal.verifiedSha`). No level: `null`. A goal with a level but no recorded sha answers
 * no `sha`, which the tools refuse as `verified_sha_mismatch`. Pinned by
 * `mission-git-merge-loop.test.ts`.
 */
export function defaultVerificationOf(goals: {
  get(id: string): Pick<Goal, 'verificationLevel' | 'verifiedSha'> | null;
}): PrMergeDeps['verificationOf'] {
  return async ({ goalId }) => {
    const goal = goals.get(goalId);
    if (!goal?.verificationLevel) return null;
    return {
      level: goal.verificationLevel,
      ...(goal.verifiedSha ? { sha: goal.verifiedSha } : {}),
    };
  };
}

/**
 * The workspace HEAD of a goal: `git rev-parse HEAD` in the goal's own box workspace (`goal:<id>`,
 * the one its attempts and the verifier ran in) through the mission `GitExec`. `null` for a goal that
 * is not a mission goal, a box that is gone, or an answer that is not a commit id: nothing is
 * recorded then and the merge tools refuse. Never throws.
 */
export function createGoalHeadOf(
  gitExec: GitExec,
  missionOfGoal: (goalId: string) => string | null,
): (goal: Pick<Goal, 'id'>) => Promise<string | null> {
  return async (goal) => {
    try {
      const missionId = missionOfGoal(goal.id);
      if (missionId === null) return null;
      const r = await gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], {
        cwd: '',
        missionId,
        where: 'worktree',
        workspaceKey: `goal:${goal.id}`,
      });
      const sha = r.stdout.trim();
      return r.code === 0 && SHA.test(sha) ? sha : null;
    } catch {
      return null;
    }
  };
}

/**
 * Wraps the verifier so a converged `verified` result also carries the commit it was verified at.
 * `headOf` is read AFTER `verify` returns, from the same workspace, so the sha is the HEAD the checks
 * just ran against; a failing read leaves the result without a sha. Pinned by
 * `mission-git-merge-loop.test.ts`.
 */
export function withVerifiedSha(
  verifier: GoalVerifierPort,
  headOf: (goal: Goal) => Promise<string | null>,
): GoalVerifierPort {
  return {
    needsApproval: (g) => verifier.needsApproval(g),
    latestDraftRev: (id) => verifier.latestDraftRev(id),
    autoLock: (g) => verifier.autoLock(g),
    captureBaseline: (g) => verifier.captureBaseline(g),
    approvedCheckDescriptions: (g) => verifier.approvedCheckDescriptions(g),
    verify: async (i) => {
      const result = await verifier.verify(i);
      if (result.decision !== 'converged' || result.level !== 'verified') return result;
      const sha = await headOf(i.goal).catch(() => null);
      return sha === null ? result : { ...result, verifiedSha: sha };
    },
  };
}
