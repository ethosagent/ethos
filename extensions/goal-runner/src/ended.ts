// `GoalRunnerConfig.onGoalEnded`: the one place the callback is invoked and its failures contained.
//
// Single owner of the terminal notification: `GoalWorkspaceHooks` (./workspace-port) is the only
// caller, from `statusWritten` (completed / exhausted / failed) and `parked(.., 'cancelled')`, i.e.
// after a status write that APPLIED, so a refused write (a cancelled or taken-over goal) never
// notifies. Every status write in the runner (`GoalRunner.setStatus`, `finishReview`, `cancel`,
// `rejectAwaitingApproval`) reports through those two calls; this file never writes goal status.
// Pinned by `__tests__/on-goal-ended.test.ts` ("fires once ...", "a throwing callback ...").

import type { Goal, GoalStatus, GoalStore, Logger, VerificationLevel } from '@ethosagent/types';

/** The statuses that end a goal's run for good (until a person resumes it). */
export type GoalTerminalStatus = 'completed' | 'exhausted' | 'failed' | 'cancelled';

export type OnGoalEnded = (
  goal: Goal,
  status: GoalTerminalStatus,
  verificationLevel: VerificationLevel | null,
) => void;

/**
 * Binds the callback to the goal store. The callback receives the goal as stored AFTER the write,
 * so `goal.status` equals `status`. A throw, or a rejected promise from an async callback, is
 * logged through `logger` (no `console`) and swallowed: the goal is already terminal and a host's
 * bookkeeping must not break the runner. Absent callback: returns `undefined`.
 */
export function createGoalEndedNotifier(deps: {
  store: Pick<GoalStore, 'get'>;
  onGoalEnded: OnGoalEnded | undefined;
  logger?: Logger | undefined;
}): ((goalId: string, status: GoalStatus) => void) | undefined {
  const { onGoalEnded, store, logger } = deps;
  if (onGoalEnded === undefined) return undefined;
  const fail = (goalId: string, err: unknown) =>
    logger?.warn('goal runner: onGoalEnded failed; the goal stays ended', {
      goalId,
      error: String(err),
    });
  return (goalId, status) => {
    if (
      status !== 'completed' &&
      status !== 'exhausted' &&
      status !== 'failed' &&
      status !== 'cancelled'
    ) {
      return;
    }
    try {
      const goal = store.get(goalId);
      if (goal === null) return;
      const result: unknown = onGoalEnded(goal, status, goal.verificationLevel ?? null);
      if (result instanceof Promise) result.catch((err: unknown) => fail(goalId, err));
    } catch (err) {
      fail(goalId, err);
    }
  };
}
