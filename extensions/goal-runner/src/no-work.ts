// An attempt that ran no tool and never called goal_complete did no work, so there is nothing to verify.
// Split out of index.ts to hold the source-size gate. Enforced in GoalRunner.runAttemptLoop; pinned by
// __tests__/no-work.test.ts.
import type { Goal } from '@ethosagent/types';
import type { GoalVerifierPort, GoalVerifyResult } from './verifier-port';

/** Sent once, on the same session, after an attempt that did nothing. */
export const NO_WORK_NUDGE =
  'You have not done any work yet: no tool ran and goal_complete was not called. The checks are ' +
  'approved and the work is not waiting for anything. Start the work now with your tools, and call ' +
  'goal_complete when it is finished.';

/**
 * Whether an attempt that ran `tools` tools owes work: its goal has approved checks (so the verifier would
 * run) and no tool ran. A goal without approved checks keeps its text-only attempts, and so does a goal
 * `verifyOnly` names (`GoalRunnerConfig.verifyOnly`: its attempt runs no turn by design).
 */
export function owesWork(
  verifier: GoalVerifierPort | undefined,
  goal: Goal,
  tools: number,
  verifyOnly?: (goal: Goal) => boolean,
): boolean {
  if (tools !== 0 || verifyOnly?.(goal) === true) return false;
  return (verifier?.approvedCheckDescriptions(goal).length ?? 0) > 0;
}

/** Stands in for the verifier on an attempt that did no work: a failed attempt, so retry or exhaustion follows. */
export function noWorkVerifier(verifier: GoalVerifierPort): GoalVerifierPort {
  return {
    ...verifier,
    verify: async (): Promise<GoalVerifyResult> => ({
      score: 0,
      perCriterion: [
        {
          id: 'no_work',
          pass: false,
          evidence: 'no tool ran and goal_complete was not called',
          gap: 'The attempt did no work: no tool ran and goal_complete was not called. Start the work with your tools.',
          status: 'fail',
        },
      ],
      flags: ['no_work'],
      decision: 'retry',
    }),
  };
}
