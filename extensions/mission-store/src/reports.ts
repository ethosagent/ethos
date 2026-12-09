import type Database from '@ethosagent/sqlite';
import type {
  MissionReport,
  MissionReportClaim,
  MissionReportSettle,
  NewMissionReport,
} from '@ethosagent/types';
import { REPORT_COLS } from './rows';

// Report statements. Each write runs inside the caller's `BEGIN IMMEDIATE` transaction
// (`SQLiteMissionStore.write`).

export function selectReport(db: Database.Database, id: string): MissionReport | null {
  const row = db.prepare(`SELECT ${REPORT_COLS} FROM reports WHERE id = ?`).get(id);
  return row === undefined ? null : (row as MissionReport);
}

export function insertReportRow(
  db: Database.Database,
  i: NewMissionReport,
  createdAt: string,
): void {
  db.prepare(
    `INSERT INTO reports (id, mission_id, kind, period_start, period_end, facts_json, facts_sha256,
       body_md, delivery_ref, state, owner_channel, audience, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    i.id,
    i.missionId,
    i.kind,
    i.periodStart ?? null,
    i.periodEnd ?? null,
    i.factsJson,
    i.factsSha256,
    i.bodyMd ?? null,
    i.deliveryRef ?? null,
    i.state,
    i.ownerChannel ?? null,
    i.audience ?? null,
    createdAt,
  );
}

/** Settles a `composed` report (only the claim holder when `claimToken` is given); rows changed. */
export function settleReportRow(
  db: Database.Database,
  id: string,
  patch: MissionReportSettle,
): number {
  return db
    .prepare(
      `UPDATE reports SET state = ?, body_md = COALESCE(?, body_md),
         delivery_ref = COALESCE(?, delivery_ref), sent_at = COALESCE(?, sent_at),
         attempts = COALESCE(?, attempts),
         owner_channel = COALESCE(?, owner_channel), audience = COALESCE(?, audience),
         claim_token = CASE WHEN ? IS NULL THEN NULL ELSE claim_token END, claimed_until = ?
       WHERE id = ? AND state = 'composed' AND (? IS NULL OR claim_token = ?)`,
    )
    .run(
      patch.state,
      patch.bodyMd ?? null,
      patch.deliveryRef ?? null,
      patch.sentAt ?? null,
      patch.attempts ?? null,
      patch.ownerChannel ?? null,
      patch.audience ?? null,
      patch.renewUntil ?? null,
      patch.renewUntil ?? null,
      id,
      patch.claimToken ?? null,
      patch.claimToken ?? null,
    ).changes;
}

/** Claims a `composed` report that is unclaimed, lapsed or already ours; rows changed. */
export function claimReportRow(
  db: Database.Database,
  id: string,
  claim: MissionReportClaim,
): number {
  return db
    .prepare(
      `UPDATE reports SET claim_token = ?, claimed_until = ?, attempts = attempts + ?
       WHERE id = ? AND state = 'composed'
         AND (claimed_until IS NULL OR claimed_until <= ? OR claim_token = ?)`,
    )
    .run(claim.token, claim.until, claim.countAttempt ? 1 : 0, id, claim.now, claim.token).changes;
}
