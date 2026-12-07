import type Database from '@ethosagent/sqlite';
import type { BriefRow } from '@ethosagent/types';
import { type BriefDbRow, toBrief } from './rows';

/** Sets or clears `initiatives.mission_id`. False for an unknown initiative. */
export function setMissionLinkRow(
  db: Database.Database,
  initiativeId: string,
  missionId: string | null,
): boolean {
  return (
    db.prepare('UPDATE initiatives SET mission_id = ? WHERE id = ?').run(missionId, initiativeId)
      .changes > 0
  );
}

/** The linked mission, or null when the initiative is unlinked or unknown. */
export function selectMissionLink(db: Database.Database, initiativeId: string): string | null {
  const row = db.prepare('SELECT mission_id FROM initiatives WHERE id = ?').get(initiativeId) as
    | { mission_id: string | null }
    | undefined;
  return row?.mission_id ?? null;
}

/** Ids of the initiatives linked to `missionId`, by `idx_initiatives_mission_id`, rowid order. */
export function selectInitiativesLinkedTo(db: Database.Database, missionId: string): string[] {
  const rows = db
    .prepare('SELECT id FROM initiatives WHERE mission_id = ? ORDER BY rowid')
    .all(missionId) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/**
 * Briefs of the initiatives linked to `missionId`, oldest first, rowid tie-break. Uses
 * `idx_initiatives_mission_id` for the link; the briefs and explorations joins are by primary key
 * and `exploration_id`, so the cost grows with the mission's briefs, not the ledger.
 */
export function selectBriefsForMission(db: Database.Database, missionId: string): BriefRow[] {
  const rows = db
    .prepare(
      `SELECT b.id, b.exploration_id, b.version, b.body_md, b.recommended_option, b.partial
       FROM briefs b
       JOIN explorations e ON e.id = b.exploration_id
       JOIN initiatives i ON i.id = e.initiative_id
       WHERE i.mission_id = ? ORDER BY b.created_at, b.rowid`,
    )
    .all(missionId) as BriefDbRow[];
  return rows.map(toBrief);
}
