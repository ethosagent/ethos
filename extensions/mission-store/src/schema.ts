// Mission ledger DDL (plan missions, "Data model"). Every table is STRICT;
// ordered reads tie-break on rowid (never in SELECT *). Timestamps are ISO-8601 UTC strings.

export const MISSION_STORE_SCHEMA_VERSION = 2;

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS missions (
    id TEXT PRIMARY KEY, personality_id TEXT NOT NULL, title TEXT NOT NULL,
    charter_path TEXT NOT NULL, charter_sha256 TEXT NOT NULL, grant_version INTEGER NOT NULL,
    level INTEGER NOT NULL CHECK (level BETWEEN 0 AND 4),
    mode TEXT NOT NULL CHECK (mode IN ('standard','yolo')),
    state TEXT NOT NULL CHECK (state IN ('draft','active','paused','stopped','ended')),
    trace_id TEXT NOT NULL UNIQUE, paused_reason TEXT, paused_reason_code TEXT,
    stop_reason TEXT, stop_reason_code TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    CHECK (paused_reason_code IS NULL OR paused_reason_code IN ('missions_disabled','yolo_not_allowed',
      'charter_changed_outside_service','reassign_pending','charter_row_mismatch','owner_paused','charter_invalid')),
    CHECK (stop_reason_code IS NULL OR stop_reason_code IN ('owner_stopped','stop_condition','system_stopped'))
  ) STRICT;

  -- stopped and ended are terminal: the row never changes again (the machine refuses it first; this
  -- is the store-level backstop). Schema v1 to v2 only rebuilds reports (REPORTS_V2_MIGRATION); nothing else migrates,
  -- a dev db created before this trigger needs to be recreated.
  CREATE TRIGGER IF NOT EXISTS missions_terminal_immutable BEFORE UPDATE ON missions
    WHEN OLD.state IN ('stopped','ended')
    BEGIN SELECT RAISE(ABORT, 'mission is terminal'); END;

  -- A terminal row cannot be deleted, and INSERT OR REPLACE (which deletes the old row without firing
  -- DELETE triggers) cannot overwrite an existing id: refuse both, like mission_events.
  CREATE TRIGGER IF NOT EXISTS missions_terminal_no_delete BEFORE DELETE ON missions
    WHEN OLD.state IN ('stopped','ended')
    BEGIN SELECT RAISE(ABORT, 'mission is terminal'); END;
  CREATE TRIGGER IF NOT EXISTS missions_no_replace BEFORE INSERT ON missions
    WHEN EXISTS (SELECT 1 FROM missions WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'mission already exists'); END;

  CREATE TABLE IF NOT EXISTS mission_versions (
    mission_id TEXT NOT NULL, version_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    title TEXT NOT NULL, done_when_md TEXT NOT NULL,
    spec_json TEXT, spec_sha256 TEXT, premortem_event_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('draft','scoped','locked','in_progress','achieved','parked')),
    scope_decided_by TEXT, locked_at TEXT, achieved_at TEXT,
    PRIMARY KEY (mission_id, version_id)
  ) STRICT;
  -- spec is write-once: once spec_sha256 is set, spec_json and spec_sha256 never change
  CREATE TRIGGER IF NOT EXISTS mission_versions_spec_locked BEFORE UPDATE OF spec_json, spec_sha256 ON mission_versions
    WHEN OLD.spec_sha256 IS NOT NULL BEGIN SELECT RAISE(ABORT, 'mission version spec is locked'); END;
  -- INSERT OR REPLACE deletes the old row without firing DELETE triggers, so a REPLACE or a
  -- DELETE-then-reinsert would bypass the lock: refuse both on a locked version.
  CREATE TRIGGER IF NOT EXISTS mission_versions_no_replace BEFORE INSERT ON mission_versions
    WHEN EXISTS (SELECT 1 FROM mission_versions WHERE mission_id = NEW.mission_id
      AND version_id = NEW.version_id AND spec_sha256 IS NOT NULL)
    BEGIN SELECT RAISE(ABORT, 'mission version spec is locked'); END;
  CREATE TRIGGER IF NOT EXISTS mission_versions_no_delete_locked BEFORE DELETE ON mission_versions
    WHEN OLD.spec_sha256 IS NOT NULL BEGIN SELECT RAISE(ABORT, 'mission version spec is locked'); END;

  CREATE TABLE IF NOT EXISTS milestones (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, version_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    scope_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','running','validating','passed','failed','parked')),
    attempts INTEGER NOT NULL DEFAULT 0, summary_md TEXT, validator_verdict_json TEXT,
    demo_evidence_ids TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, closed_at TEXT
  ) STRICT;

  CREATE TABLE IF NOT EXISTS backlog_items (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, version_id TEXT, milestone_id TEXT,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('brief','discovery','premortem','event','owner')),
    source_ref TEXT, title TEXT NOT NULL, body_md TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('code','other')),
    rank REAL NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('proposed','adopted','rejected','parked','in_goal','done','failed')),
    decision_event_id TEXT, goal_id TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS mission_actions (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, goal_id TEXT, attempt_n INTEGER, tool_call_id TEXT,
    tool_name TEXT NOT NULL,
    action_class TEXT NOT NULL CHECK (action_class IN ('pr_open','pr_merge','deploy','rollback','repo_create',
      'service_create','workspace','spend','payment','outbound_message','delete_unowned','domain_purchase','dns_change','undo')),
    target TEXT NOT NULL, reversible INTEGER NOT NULL CHECK (reversible IN (0,1)), undo_recipe_json TEXT,
    state TEXT NOT NULL CHECK (state IN ('intent','done','failed','undone','undo_failed')),
    cost_usd REAL NOT NULL DEFAULT 0, parent_action_id TEXT, event_id TEXT NOT NULL,
    created_at TEXT NOT NULL, finished_at TEXT,
    CHECK (reversible = 0 OR undo_recipe_json IS NOT NULL)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS mission_events (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, trace_id TEXT NOT NULL, parent_id TEXT,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    ref_store TEXT CHECK (ref_store IN ('missions','initiatives','goals','observability','evidence')),
    ref_id TEXT, payload_json TEXT NOT NULL, redacted INTEGER NOT NULL CHECK (redacted IN (0,1)), at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_mission_events_mission ON mission_events(mission_id, at);
  CREATE INDEX IF NOT EXISTS idx_mission_events_parent ON mission_events(parent_id);
  CREATE INDEX IF NOT EXISTS idx_mission_events_ref ON mission_events(mission_id, kind, ref_id);
  CREATE TRIGGER IF NOT EXISTS mission_events_no_update BEFORE UPDATE ON mission_events
    BEGIN SELECT RAISE(ABORT, 'mission event is immutable'); END;
  -- INSERT OR REPLACE deletes the old row without firing DELETE triggers: refuse any INSERT
  -- that reuses an event id.
  CREATE TRIGGER IF NOT EXISTS mission_events_no_replace BEFORE INSERT ON mission_events
    WHEN EXISTS (SELECT 1 FROM mission_events WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'mission event is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS mission_events_no_delete BEFORE DELETE ON mission_events
    BEGIN SELECT RAISE(ABORT, 'mission event is immutable'); END;

  CREATE TABLE IF NOT EXISTS wakeups (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('cron','event','self')), reason TEXT NOT NULL,
    fire_at TEXT NOT NULL, event_ref TEXT, reservation_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending','fired','skipped','expired','refused')),
    created_by_event_id TEXT NOT NULL, created_at TEXT NOT NULL, fired_at TEXT
  ) STRICT;

  CREATE TABLE IF NOT EXISTS mission_reservations (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, day TEXT NOT NULL, reserved_usd REAL NOT NULL,
    holder TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('daily','milestone','retro','fyi','question')),
    period_start TEXT, period_end TEXT, facts_json TEXT NOT NULL, facts_sha256 TEXT NOT NULL, body_md TEXT,
    delivery_ref TEXT,
    state TEXT NOT NULL CHECK (state IN ('composed','sent','skipped_empty','owed','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    claimed_until TEXT, claim_token TEXT,
    owner_channel TEXT, audience TEXT CHECK (audience IN ('private','shared')),
    created_at TEXT NOT NULL, sent_at TEXT
  ) STRICT;
`;

/**
 * v2: `reports` gains `attempts`, the claim lease (`claimed_until`, `claim_token`), the channel binding (`owner_channel`, `audience`) and the `failed` state. SQLite cannot alter a CHECK, so the table is
 * rebuilt in the migration's transaction (`migrate`, packages/sqlite). Pinned by
 * `__tests__/report-migration.test.ts`.
 */
export const REPORTS_V2_MIGRATION = `
  ALTER TABLE reports RENAME TO reports_v1;
  CREATE TABLE reports (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('daily','milestone','retro','fyi','question')),
    period_start TEXT, period_end TEXT, facts_json TEXT NOT NULL, facts_sha256 TEXT NOT NULL, body_md TEXT,
    delivery_ref TEXT,
    state TEXT NOT NULL CHECK (state IN ('composed','sent','skipped_empty','owed','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    claimed_until TEXT, claim_token TEXT,
    owner_channel TEXT, audience TEXT CHECK (audience IN ('private','shared')),
    created_at TEXT NOT NULL, sent_at TEXT
  ) STRICT;
  INSERT INTO reports (id, mission_id, kind, period_start, period_end, facts_json, facts_sha256,
    body_md, delivery_ref, state, attempts, created_at, sent_at)
    SELECT id, mission_id, kind, period_start, period_end, facts_json, facts_sha256,
    body_md, delivery_ref, state, 0, created_at, sent_at FROM reports_v1 ORDER BY rowid;
  DROP TABLE reports_v1;
`;
