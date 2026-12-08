import type { ToolResult, VerificationLevel } from '@ethosagent/types';
import type { MissionCallRef } from './git';

/**
 * The "only a commit a goal of this mission verified" gate shared by `pr_merge`, `git_merge` (merge.ts)
 * and `git_push` with a `sha` (git.ts). One definition, so the push of a checked commit and its merge
 * can never disagree. Enforcers and pins are in merge.ts's header (G-MSN-VERIFY).
 */
export interface VerificationOfPort {
  /**
   * Whether a goal of this mission was verified at `sha` (the commit being merged): its plan 03
   * level and the commit it was verified at, or `null` when none was. A result whose `sha` is not the
   * commit is refused (`verified_sha_mismatch`). `goalId` is the CALLING goal.
   */
  verificationOf(mission: {
    missionId: string;
    goalId: string;
    sha?: string;
  }): Promise<{ level: VerificationLevel; sha?: string } | null>;
}

export const refusal = (error: string): ToolResult => ({
  ok: false,
  code: 'not_available',
  error,
});

export const NOT_VERIFIED =
  'not_verified: no goal of this mission is verified by the sandboxed verifier';

/** `null` when the goal was verified at exactly `commit`; a missing sha is a mismatch. */
export const shaRefusal = (verifiedSha: string | undefined, commit: string): ToolResult | null =>
  verifiedSha === commit
    ? null
    : refusal('verified_sha_mismatch: the goal was not verified at the commit being merged');

/**
 * The refusal unless a goal of this mission was verified at exactly `commit` (the PR head, the
 * branch head about to merge, or the sha being pushed): `verificationOf` is keyed by commit, not by
 * the calling goal.
 */
export async function verifiedRefusal(
  deps: Partial<VerificationOfPort>,
  mission: MissionCallRef,
  commit: string,
): Promise<ToolResult | null> {
  let verified: Awaited<ReturnType<VerificationOfPort['verificationOf']>> = null;
  try {
    verified =
      (await deps.verificationOf?.({
        missionId: mission.missionId,
        goalId: mission.goalId ?? '',
        sha: commit,
      })) ?? null;
  } catch {
    verified = null;
  }
  return verified?.level === 'verified' ? shaRefusal(verified.sha, commit) : refusal(NOT_VERIFIED);
}
