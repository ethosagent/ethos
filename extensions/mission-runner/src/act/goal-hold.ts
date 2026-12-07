import { randomUUID } from 'node:crypto';
import type { MissionReservation, MissionStoreNoUpdate } from '@ethosagent/types';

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
