import type Database from '@ethosagent/sqlite';
import type { Milestone, MilestoneResult } from '@ethosagent/types';
import { MILESTONE_COLS, type MilestoneDbRow, toMilestone } from './rows';

// Milestone statements. Each write runs inside the caller's `BEGIN IMMEDIATE` transaction
// (`SQLiteMissionStore.write`).

export function selectMilestone(db: Database.Database, id: string): Milestone | null {
  const row = db.prepare(`SELECT ${MILESTONE_COLS} FROM milestones WHERE id = ?`).get(id);
  return row === undefined ? null : toMilestone(row as MilestoneDbRow);
}

export function selectMilestones(
  db: Database.Database,
  missionId: string,
  versionId?: string,
): Milestone[] {
  const where = versionId ? 'mission_id = ? AND version_id = ?' : 'mission_id = ?';
  const params = versionId ? [missionId, versionId] : [missionId];
  return (
    db
      .prepare(`SELECT ${MILESTONE_COLS} FROM milestones WHERE ${where} ORDER BY ordinal, rowid`)
      .all(...params) as MilestoneDbRow[]
  ).map(toMilestone);
}

/** A summary or verdict left out keeps what the row has (`COALESCE`). */
export function updateMilestoneResult(db: Database.Database, id: string, r: MilestoneResult): void {
  db.prepare(
    `UPDATE milestones SET attempts = ?, summary_md = COALESCE(?, summary_md),
       validator_verdict_json = COALESCE(?, validator_verdict_json) WHERE id = ?`,
  ).run(r.attempts, r.summaryMd ?? null, r.validatorVerdictJson ?? null, id);
}
