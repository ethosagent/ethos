import type { BacklogItem, MissionActor, MissionState, MissionStore } from '@ethosagent/types';
import { isOwnerActor } from './actor';
import type { MissionAudit } from './tell/audit';

// The two backlog moves an owner question makes, split out of `state-machine.ts` (size gate). They
// are called only by `MissionStateMachine.parkBacklogForQuestion` and `.settleParkedBacklog`, which
// stay the one public door (single-owner.test.ts keeps the mission-row writer there).

type MovesStore = Pick<MissionStore, 'atomic' | 'getMission' | 'listBacklog' | 'setBacklogState'>;
type GoalEndStore = Pick<MissionStore, 'atomic' | 'findBacklogByGoalId' | 'setBacklogState'>;

/**
 * An `in_goal` item's end state from its goal's end, with a `goal_ended` event (`MissionStateMachine.
 * settleBacklogForGoal`, `.requeueAfterSeed`). `adopted` is a requeue: the goal is cleared so the next one
 * is a new goal. Null when no item has this goal or it is no longer `in_goal`.
 */
export function settleItemForGoal(
  deps: { store: GoalEndStore; audit: Pick<MissionAudit, 'append'> },
  goalId: string,
  to: Extract<BacklogItem['state'], 'done' | 'failed' | 'parked' | 'adopted'>,
  detail: { status: string; verificationLevel: string | null; extra?: Record<string, unknown> },
): BacklogItem | null {
  const { store, audit } = deps;
  return store.atomic(() => {
    const item = store.findBacklogByGoalId(goalId);
    if (item === null || item.state !== 'in_goal') return null;
    audit.append({
      missionId: item.missionId,
      kind: 'goal',
      actor: 'system',
      refStore: 'goals',
      refId: goalId,
      ...(item.decisionEventId !== null ? { parentId: item.decisionEventId } : {}),
      payload: {
        code: 'goal_ended',
        item_id: item.id,
        goal_id: goalId,
        status: detail.status,
        verification_level: detail.verificationLevel,
        item_state: to,
        ...detail.extra,
      },
    });
    return to === 'adopted'
      ? store.setBacklogState(item.id, to, undefined, null)
      : store.setBacklogState(item.id, to);
  });
}

const TERMINAL: readonly MissionState[] = ['stopped', 'ended'];

/** `adopted` or `in_goal` to `parked` for ONE item of a live mission; null otherwise. */
export function parkItem(store: MovesStore, missionId: string, itemId: string): BacklogItem | null {
  return store.atomic(() => {
    const st = store.listBacklog(missionId).find((i) => i.id === itemId)?.state;
    const live = !TERMINAL.includes(store.getMission(missionId)?.state ?? 'ended');
    return live && (st === 'adopted' || st === 'in_goal')
      ? store.setBacklogState(itemId, 'parked')
      : null;
  });
}

/**
 * A `failed` item back to `in_goal` on the goal it is still linked to, with a `goal` event
 * `goal_budget_stop_restored` (`MissionStateMachine.restoreBudgetStop`). For an item failed by a goal stopped at its
 * cost cap before such a stop waited for budget (`settleBudgetStops`, act/budget-stop.ts, which checks the goal).
 * Null when no item has this goal or it is not `failed`. Pinned by `budget-stop-failed.test.ts`.
 */
export function restoreCapStop(
  deps: { store: GoalEndStore; audit: Pick<MissionAudit, 'append'> },
  goalId: string,
  why: string,
): BacklogItem | null {
  const { store, audit } = deps;
  return store.atomic(() => {
    const item = store.findBacklogByGoalId(goalId);
    if (item === null || item.state !== 'failed') return null;
    audit.append({
      missionId: item.missionId,
      kind: 'goal',
      actor: 'system',
      refStore: 'goals',
      refId: goalId,
      ...(item.decisionEventId !== null ? { parentId: item.decisionEventId } : {}),
      payload: { code: 'goal_budget_stop_restored', item_id: item.id, goal_id: goalId, why },
    });
    return store.setBacklogState(item.id, 'in_goal');
  });
}

/**
 * `parked` to `adopted` or `failed`, for an owner or `mission:auto` only; null when not parked. The goal link is
 * kept (a question's park resumes the SAME goal) unless `clearGoal`: an item whose goal already ended must drop
 * the link, or the next goal's `linkBacklogGoal` is refused and the ended goal is reported ended again
 * (`releaseRedraftParks`, pinned by `redraft-relink.test.ts`).
 */
export function settleParkedItem(
  store: MovesStore,
  missionId: string,
  itemId: string,
  to: Extract<BacklogItem['state'], 'adopted' | 'failed'>,
  actor: MissionActor,
  opts: { clearGoal?: boolean } = {},
): BacklogItem | null {
  if (actor !== 'mission:auto' && !isOwnerActor({ id: actor })) {
    throw new Error('owner_required: only an owner or mission:auto can settle a parked item');
  }
  return store.atomic(() => {
    const item = store.listBacklog(missionId).find((i) => i.id === itemId);
    if (item?.state !== 'parked') return null;
    return opts.clearGoal === true
      ? store.setBacklogState(itemId, to, undefined, null)
      : store.setBacklogState(itemId, to);
  });
}
