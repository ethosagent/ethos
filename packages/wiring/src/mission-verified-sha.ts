import type { GoalVerifierPort } from '@ethosagent/goal-runner';
import type { PrMergeDeps } from '@ethosagent/tools-missions';
import type { Goal, MissionAction } from '@ethosagent/types';
import type { MaterializeResult } from './mission-verify-workspace';

type LedgerRow = Pick<MissionAction, 'actionClass' | 'state' | 'undoRecipeJson'>;

/** The merged sha (`recipe.to`) of an undone `git_merge` row, else `null` (also for an unreadable recipe). */
function undoneMergeOf(a: LedgerRow): string | null {
  if (a.actionClass !== 'git_merge' || a.state !== 'undone') return null;
  try {
    const to = (JSON.parse(a.undoRecipeJson ?? 'null') as { to?: unknown } | null)?.to;
    return typeof to === 'string' ? to : null;
  } catch {
    return null;
  }
}

/**
 * The default `verificationOf` of `pr_merge` / `git_merge`, keyed by COMMIT (G-MSN-VERIFY): the
 * answer is `verified` at `sha` only when some completed goal of the SAME mission (`origin`
 * `mission:<id>`) has `verificationLevel` exactly `verified` and `verifiedSha === sha`. The caller
 * goal must itself belong to the mission (the tools already refuse a call with no goal). No `sha`,
 * another mission, `verified_host` or another commit: `null`. A commit whose `git_merge` was UNDONE
 * (a `git_merge` ledger row of the mission in state `undone`, whose recipe `to` is that sha) is
 * `null` too: the undo says the owner took that merge back, so the old verification does not
 * authorize landing it again (L3). Limitation: that check lists the mission's ledger rows and scans
 * them on every merge call, O(rows of the mission). Pinned by `mission-git-merge-loop.test.ts`.
 */
export function defaultVerificationOf(
  goals: {
    get(id: string): Pick<Goal, 'origin'> | null;
    list(opts?: {
      status?: Goal['status'];
    }): Array<Pick<Goal, 'origin' | 'verificationLevel' | 'verifiedSha'>>;
  },
  actionsOf: (missionId: string) => readonly LedgerRow[] | Promise<readonly LedgerRow[]> = () => [],
): PrMergeDeps['verificationOf'] {
  return async ({ missionId, goalId, sha }) => {
    const origin = `mission:${missionId}`;
    if (sha === undefined || goals.get(goalId)?.origin !== origin) return null;
    if ((await actionsOf(missionId)).some((a) => undoneMergeOf(a) === sha)) return null;
    const hit = goals
      .list({ status: 'completed' })
      .some(
        (g) => g.origin === origin && g.verificationLevel === 'verified' && g.verifiedSha === sha,
      );
    return hit ? { level: 'verified', sha } : null;
  };
}

export interface MissionWorkspacesPort {
  /** `materializeGoalCommit` for a mission goal; `null` for a goal that is not one. */
  materialize(goal: Pick<Goal, 'id'>): Promise<MaterializeResult | null>;
  /** `contained(personalityId, 'goal:<id>')`: the goal's exec ran in the mission box. */
  contained(goal: Pick<Goal, 'id' | 'personalityId'>): boolean;
}

export interface MissionWorkspaces {
  /** Materializes `goal` and registers it live; the registration lasts until `release`. Throws on a hard failure. */
  prepare(goal: Goal): Promise<MaterializeResult | null>;
  release(goalId: string): void;
  /** The verify dir while `goal` is live, else `fallback` (the host workdir of every other goal). */
  workdirOf(goal: Pick<Goal, 'id'>, fallback: string): string;
  /** True only for a goal whose commit was materialized by the call in progress. */
  materialized(goal: Pick<Goal, 'id'>): boolean;
  /** `materialized` AND the goal's exec is contained: the only mission case `workerSandboxed` counts. */
  sandboxed(goal: Pick<Goal, 'id' | 'personalityId'>): boolean;
}

/** The per-goal "materialized by this call" map (G-MSN-VERIFY): set by `withMissionWorkspace`, read by the verifier. */
export function createMissionWorkspaces(port: MissionWorkspacesPort): MissionWorkspaces {
  const live = new Map<string, string>();
  const ws: MissionWorkspaces = {
    prepare: async (goal) => {
      live.delete(goal.id);
      const r = await port.materialize(goal);
      if (r === null || (!r.ok && r.code === 'no_box')) return null;
      if (r.ok) live.set(goal.id, r.dir);
      return r;
    },
    release: (id) => void live.delete(id),
    workdirOf: (goal, fallback) => live.get(goal.id) ?? fallback,
    materialized: (goal) => live.has(goal.id),
    sandboxed: (goal) => live.has(goal.id) && port.contained(goal),
  };
  return ws;
}

/**
 * `buildLock`'s workspace step (the human-approval path, outside `withMissionWorkspace`): materializes
 * the goal and answers the release `buildLock` must run in a `finally`, so the registration does not
 * outlive the lock build (a later build, after the box HEAD moved, materializes again). Inside a
 * wrapped call the goal is already materialized: nothing to do, nothing to release (`undefined`).
 * Throws `mission_workspace_<code>` on a hard failure. Pinned by `mission-lock-workspace.test.ts`.
 */
export async function prepareForLock(
  ws: MissionWorkspaces,
  goal: Goal | Pick<Goal, 'id'>,
): Promise<(() => void) | undefined> {
  if (ws.materialized(goal)) return undefined;
  const r = await ws.prepare(goal as Goal);
  if (r !== null && !r.ok) {
    ws.release(goal.id);
    throw new Error(`mission_workspace_${r.code}`);
  }
  return () => ws.release(goal.id);
}

const notCommitted = (code: string): boolean => code === 'dirty_tree' || code === 'detached_head';

/**
 * Wraps the verifier so a mission goal's checks run on the exact commit they stamp (G-MSN-VERIFY).
 * `autoLock`, `captureBaseline` and `verify` first materialize the goal's committed HEAD
 * (`materializeGoalCommit`) and hold it live for the call, so `workdirOf` points the check sandbox at
 * the verify dir. A converged `verified` result carries `verifiedSha` = the materialized sha, never a
 * later HEAD read. A dirty tree or detached HEAD at verify time is a synthetic `retry` flagged
 * `workspace_not_committed` (it uses an attempt, no review park); any other failure throws, so the
 * goal fails closed. A goal that is not a mission goal, or a mission with no box, passes through
 * unchanged and is never stamped. Pinned by `mission-git-merge-loop.test.ts`.
 */
export function withMissionWorkspace(
  verifier: GoalVerifierPort,
  ws: MissionWorkspaces,
): GoalVerifierPort {
  const holding = async <T>(
    goal: Goal,
    run: (r: MaterializeResult | null) => Promise<T>,
  ): Promise<T> => {
    try {
      return await run(await ws.prepare(goal));
    } finally {
      ws.release(goal.id);
    }
  };
  const hard = (r: MaterializeResult | null): void => {
    if (r !== null && !r.ok) throw new Error(`mission_workspace_${r.code}`);
  };
  return {
    needsApproval: (g) => verifier.needsApproval(g),
    latestDraftRev: (id) => verifier.latestDraftRev(id),
    approvedCheckDescriptions: (g) => verifier.approvedCheckDescriptions(g),
    autoLock: (g) =>
      holding(g, async (r) => {
        hard(r);
        return verifier.autoLock(g);
      }),
    captureBaseline: (g) =>
      holding(g, async (r) => {
        hard(r);
        return verifier.captureBaseline(g);
      }),
    verify: (i) =>
      holding(i.goal, async (r) => {
        if (r !== null && !r.ok) {
          if (!notCommitted(r.code)) hard(r);
          return {
            score: 0,
            perCriterion: [],
            flags: ['workspace_not_committed'],
            decision: 'retry' as const,
          };
        }
        const result = await verifier.verify(i);
        if (r === null || result.decision !== 'converged' || result.level !== 'verified') {
          return result;
        }
        return { ...result, verifiedSha: r.sha };
      }),
  };
}
