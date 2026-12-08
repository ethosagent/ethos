import type Database from '@ethosagent/sqlite';
import type { GoalEvent, GoalEventType } from '@ethosagent/types';
import { type GoalEventRow, rowToEvent } from './rows';

/**
 * `SQLiteGoalStore.latestEventOf`: the newest event of `goalId` whose type is in `types`, by `seq`.
 * One indexed read (`goal_events_goal` on `(goal_id, seq)`), so a 1 s poll never loads a goal's whole
 * stream of tool and text events. Split from index.ts for its size limit. Pinned by
 * `__tests__/latest-event.test.ts`.
 */
export function latestEventOf(
  db: Database.Database,
  goalId: string,
  types: readonly GoalEventType[],
): GoalEvent | null {
  if (types.length === 0) return null;
  const marks = types.map(() => '?').join(', ');
  const row = db
    .prepare(
      `SELECT * FROM goal_events WHERE goal_id = ? AND event_type IN (${marks}) ORDER BY seq DESC LIMIT 1`,
    )
    .get(goalId, ...types) as GoalEventRow | undefined;
  return row === undefined ? null : rowToEvent(row);
}
