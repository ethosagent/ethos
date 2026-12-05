// Errors thrown by the goal store's lock and status writes.
//
// Split out of index.ts to hold the source-size gate; index.ts re-exports both classes.
import type { GoalStatus } from '@ethosagent/types';

export class GoalAlreadyLockedError extends Error {
  constructor(readonly goalId: string) {
    super(`goal ${goalId} already has locked checks`);
    this.name = 'GoalAlreadyLockedError';
  }
}

/** Thrown by `lockChecks({ requireStatus })` when the goal is no longer in that status. */
export class GoalStatusChangedError extends Error {
  readonly code = 'goal_status_changed';
  constructor(
    readonly goalId: string,
    readonly expected: GoalStatus,
    readonly actual: GoalStatus | null,
  ) {
    super(`goal ${goalId} is ${actual ?? 'missing'}, not ${expected}`);
    this.name = 'GoalStatusChangedError';
  }
}
