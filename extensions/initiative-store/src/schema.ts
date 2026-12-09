// Initiative ledger DDL (plan initiative-engine Task 1.2). Every table is
// STRICT; ordered reads tie-break on rowid (never in SELECT *). Timestamps are
// ISO-8601 UTC strings, so `substr(started, 1, 10)` is the UTC day.

import type Database from '@ethosagent/sqlite';

export const INITIATIVE_STORE_SCHEMA_VERSION = 4;

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS initiatives (
    id TEXT PRIMARY KEY, personality_id TEXT NOT NULL,
    origin TEXT NOT NULL CHECK (origin IN ('human','agent')), parent_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('active','self_started','paused','review','ended','stopped')),
    config_path TEXT NOT NULL, config_hash TEXT NOT NULL, version INTEGER NOT NULL,
    paused_reason TEXT, stop_reason TEXT, last_reaction_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    mission_id TEXT
  ) STRICT;

  CREATE TABLE IF NOT EXISTS config_versions (
    initiative_id TEXT NOT NULL, version INTEGER NOT NULL, hash TEXT NOT NULL, diff TEXT NOT NULL,
    session_id TEXT, confirmed_by TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (initiative_id, version)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS ideas (
    id TEXT PRIMARY KEY, initiative_id TEXT NOT NULL, origin TEXT NOT NULL CHECK (origin IN ('human','agent')),
    text TEXT NOT NULL, source_ref TEXT, created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS explorations (
    id TEXT PRIMARY KEY, initiative_id TEXT NOT NULL, idea_id TEXT, question TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('idea','proposed','exploring','rejected','stalled','briefed','adopted','parked')),
    budget_usd REAL NOT NULL, spent_usd REAL NOT NULL DEFAULT 0, estimate_usd REAL, deadline TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS windows (
    id TEXT PRIMARY KEY, initiative_id TEXT NOT NULL, exploration_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('survey','scan','window','brief')),
    started TEXT NOT NULL, ended TEXT, spent_usd REAL NOT NULL DEFAULT 0,
    tools_used TEXT NOT NULL DEFAULT '[]', reads TEXT NOT NULL DEFAULT '[]', checkpoint TEXT, end_reason TEXT
  ) STRICT;

  -- Live day-cap reservations, one per open reserved window. The cross-process enforcer of the
  -- day caps (reservations.ts); version 2, exploration_id added in version 3 (set only for an
  -- exploring window, null for survey, scan and brief). A row past expires_at is dead.
  CREATE TABLE IF NOT EXISTS window_reservations (
    window_id TEXT PRIMARY KEY, initiative_id TEXT NOT NULL, personality_id TEXT NOT NULL,
    pool INTEGER NOT NULL CHECK (pool IN (0,1)), day TEXT NOT NULL, reserved_usd REAL NOT NULL,
    holder TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, exploration_id TEXT
  ) STRICT;

  CREATE TABLE IF NOT EXISTS findings (
    id TEXT PRIMARY KEY, exploration_id TEXT NOT NULL, claim TEXT NOT NULL, source_ref TEXT NOT NULL,
    confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1), created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS briefs (
    id TEXT PRIMARY KEY, exploration_id TEXT NOT NULL, version INTEGER NOT NULL, body_md TEXT NOT NULL,
    recommended_option TEXT, partial INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, draft_yaml TEXT NOT NULL, why TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','materialised','refused')), refusal TEXT, created_at TEXT NOT NULL
  ) STRICT;

  -- Approval surfaces only.
  CREATE TABLE IF NOT EXISTS decisions (
    id TEXT PRIMARY KEY, target TEXT NOT NULL,
    gate TEXT NOT NULL CHECK (gate IN ('gate1_explore','gate2_adopt','self_start','config_change')),
    verdict TEXT NOT NULL, reason TEXT, option TEXT, decided_by TEXT NOT NULL, at TEXT NOT NULL
  ) STRICT;

  -- clarify in runs lands here, shown in the digest.
  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY, initiative_id TEXT NOT NULL, exploration_id TEXT, text TEXT NOT NULL,
    answer TEXT, created_at TEXT NOT NULL, answered_at TEXT
  ) STRICT;
`;

/**
 * Serves `listBriefsForMission`. Not in `SCHEMA`: the baseline runs on old files before migration 4
 * adds the column. Created by migration 4 and, for a fresh file (which skips migrations), by the store
 * constructor after `migrate`. Idempotent.
 */
export const MISSION_ID_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_initiatives_mission_id ON initiatives (mission_id)';

/** Version 3: a version 2 table lacks `exploration_id`; a version 1 file got the full table from the baseline. */
export const INITIATIVE_STORE_MIGRATIONS: Record<number, (db: Database.Database) => void> = {
  3: (db) => {
    const cols = db
      .prepare("SELECT name FROM pragma_table_info('window_reservations')")
      .all() as Array<{
      name: string;
    }>;
    if (!cols.some((c) => c.name === 'exploration_id')) {
      db.exec('ALTER TABLE window_reservations ADD COLUMN exploration_id TEXT');
    }
  },
  // Version 4 (missions): a nullable bookkeeping link, set only by `setMissionLink`. Never read by the runner.
  4: (db) => {
    const cols = db.prepare("SELECT name FROM pragma_table_info('initiatives')").all() as Array<{
      name: string;
    }>;
    if (!cols.some((c) => c.name === 'mission_id')) {
      db.exec('ALTER TABLE initiatives ADD COLUMN mission_id TEXT');
    }
    db.exec(MISSION_ID_INDEX_SQL);
  },
};
