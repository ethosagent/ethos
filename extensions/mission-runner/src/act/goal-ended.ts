import type {
  BacklogItem,
  Goal,
  MissionActor,
  MissionStoreNoUpdate,
  VerificationLevel,
} from '@ethosagent/types';
import type { MissionStateMachine } from '../state-machine';
import type { MissionBudget } from './budget';
import { findGoalHold } from './goal-hold';

/** The terminal statuses `GoalRunnerConfig.onGoalEnded` reports (goal-runner `GoalTerminalStatus`). */
export type MissionGoalEndStatus = 'completed' | 'exhausted' | 'failed' | 'cancelled';

export interface GoalEndedDeps {
  store: Pick<MissionStoreNoUpdate, 'findBacklogByGoalId' | 'listReservations'>;
  machine: Pick<MissionStateMachine, 'settleBacklogForGoal'>;
  budget: Pick<MissionBudget, 'settle'>;
}

const OUTCOME: Record<
  MissionGoalEndStatus,
  Extract<BacklogItem['state'], 'done' | 'failed' | 'parked'>
> = {
  completed: 'done',
  exhausted: 'failed',
  failed: 'failed',
  // An owner's cancel is a decision to stop, not a failure to retry.
  cancelled: 'parked',
};

/**
 * Mission side of `GoalRunnerConfig.onGoalEnded` (bound in `composeMissions`, Task 2.5c): settles
 * the backlog item whose goal ended, `in_goal` to `done` (completed), `failed` (exhausted, failed)
 * or `parked` (cancelled). It ignores any goal that is not a mission's: the item is found through
 * the UNIQUE `goal_id` and the goal's `origin` must be `mission:<the item's mission>`. The write is
 * `MissionStateMachine.settleBacklogForGoal`, the single writer; it moves only an `in_goal` item,
 * so a second call for the same goal writes nothing. It also settles the item's budget hold
 * (`goal-hold.ts`) with the goal's `costUsd`, or the whole hold when the cost is unknown; a hold
 * already settled is not touched again (`MissionBudget.settle` writes only a `held` one). A throw
 * reaches the goal runner, which logs and swallows it (goal-runner `createGoalEndedNotifier`).
 * Pinned by `act-backlog.test.ts` and `bridge-budget.test.ts`.
 */
export function createOnGoalEnded(
  deps: GoalEndedDeps,
): (
  goal: Pick<Goal, 'id' | 'origin' | 'costUsd'>,
  status: MissionGoalEndStatus,
  verificationLevel: VerificationLevel | null,
) => void {
  return (goal, status, verificationLevel) => {
    if (!goal.origin.startsWith('mission:')) return;
    const item = deps.store.findBacklogByGoalId(goal.id);
    if (item === null || goal.origin !== `mission:${item.missionId}`) return;
    deps.machine.settleBacklogForGoal(goal.id, OUTCOME[status], {
      status,
      verificationLevel,
    });
    const hold = findGoalHold(deps.store, item.missionId, item.id);
    if (hold !== null) {
      deps.budget.settle(
        hold.id,
        goal.costUsd ?? hold.reservedUsd,
        `mission:${item.missionId}` as MissionActor,
      );
    }
  };
}
