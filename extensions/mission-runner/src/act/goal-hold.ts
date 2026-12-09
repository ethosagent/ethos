import { randomUUID } from 'node:crypto';
import type { BacklogItem, MissionReservation, MissionStoreNoUpdate } from '@ethosagent/types';
import { isVersionVerifyItem } from '../think/version-plan';

/**
 * The budget hold a mission goal spends from (Task 2.5 review F2). The bridge takes it BEFORE the
 * goal exists (`ActBridge`, `MissionBudget.reserve`), keyed by the backlog item through the hold's
 * id, so no schema carries the link: the goal's end finds the item by `findBacklogByGoalId`, then
 * the hold by this prefix (`createOnGoalEnded`, settle). Enforcer of "one live hold per item":
 * `findGoalHold`, read before every reserve; pinned by `bridge-budget.test.ts`.
 * Limitation: the hold counts only until its TTL; a goal that runs longer stops being counted
 * until it ends and settles.
 */
export const GOAL_HOLD_TTL_MS = 7 * 86_400_000;

/** The least a goal is started with: below it a goal cannot do useful work, so it waits for budget instead. */
const GOAL_HOLD_FLOOR_USD = 1;

/** The floor for a goal whose cap is `wantUsd`: a goal capped under the floor may start with its whole cap. */
export const goalHoldFloor = (wantUsd: number): number => Math.min(GOAL_HOLD_FLOOR_USD, wantUsd);

/**
 * A goal's hold and `maxCostUsd` (audit finding 2): its cap, cut to the budget's `room` (`MissionBudget.room`:
 * day left, total left, one-off, all-missions day left), but never under `goalHoldFloor`. When the room is under
 * the floor the floor is asked for, so `MissionBudget.reserve` refuses it with the true limit's code.
 */
export const sizeGoalHold = (wantUsd: number, roomUsd: number): number =>
  Math.max(goalHoldFloor(wantUsd), Math.min(wantUsd, roomUsd));

/**
 * A version's verify goal's cost ceiling and budget hold: it never codes, so only its planning turn
 * (drafting the checks) spends. The charter's `usd_per_goal` when that is lower.
 */
export const VERIFY_GOAL_USD = 1;

/** The cap a goal for `item` is sized from, before the budget cuts it: its estimate, a verify item's lower one. */
export const goalWantUsd = (
  item: Pick<BacklogItem, 'id' | 'sourceKind'>,
  estimateUsd: number,
): number => (isVersionVerifyItem(item) ? Math.min(VERIFY_GOAL_USD, estimateUsd) : estimateUsd);

const prefixOf = (itemId: string): string => `goalhold:${itemId}:`;

/** A fresh hold id for the item (the random tail keeps a retry after a release from colliding). */
export const newGoalHoldId = (itemId: string): string =>
  `${prefixOf(itemId)}${randomUUID().slice(0, 8)}`;

/** The item's live (`held`) hold, or null. */
export function findGoalHold(
  store: Pick<MissionStoreNoUpdate, 'listReservations'>,
  missionId: string,
  itemId: string,
): MissionReservation | null {
  const prefix = prefixOf(itemId);
  return (
    store.listReservations(missionId).find((r) => r.state === 'held' && r.id.startsWith(prefix)) ??
    null
  );
}
