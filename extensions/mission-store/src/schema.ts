// Mission ledger DDL (plan missions, "Data model"). Every table is STRICT;
// ordered reads tie-break on rowid (never in SELECT *). Timestamps are ISO-8601 UTC strings.

export const MISSION_STORE_SCHEMA_VERSION = 4;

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
    source_kind TEXT NOT NULL CHECK (source_kind IN ('brief','discovery','premortem','event','owner','plan')),
    source_ref TEXT, title TEXT NOT NULL, body_md TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('code','other')),
    rank REAL NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('proposed','adopted','rejected','parked','in_goal','done','failed')),
    decision_event_id TEXT, goal_id TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS mission_actions (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, goal_id TEXT, attempt_n INTEGER, tool_call_id TEXT,
    tool_name TEXT NOT NULL,
    action_class TEXT NOT NULL CHECK (action_class IN ('pr_open','pr_merge','deploy','rollback','repo_create',
      'service_create','workspace','spend','payment','outbound_message','delete_unowned','domain_purchase','dns_change',
      'git_push','git_merge','undo')),
    target TEXT NOT NULL, reversible INTEGER NOT NULL CHECK (reversible IN (0,1)), undo_recipe_json TEXT,
    state TEXT NOT NULL CHECK (state IN ('intent','done','failed','undone','undo_failed','unresolved')),
    cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0), parent_action_id TEXT, event_id TEXT NOT NULL,
    created_at TEXT NOT NULL, finished_at TEXT,
    idempotency_key TEXT UNIQUE, result_json TEXT, reconcile_attempts INTEGER NOT NULL DEFAULT 0,
    last_reconcile_at TEXT, reservation_id TEXT, holder_pid INTEGER, holder_token TEXT, heartbeat_at TEXT,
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
    holder TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'held' CHECK (state IN ('held','spent','released')),
    spent_usd REAL CHECK (spent_usd IS NULL OR spent_usd >= 0), holder_pid INTEGER, holder_token TEXT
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

/**
 * v4: `backlog_items.source_kind` gains `plan` (the version planner's items, `think/version-plan.ts`).
 * SQLite cannot alter a CHECK, so the table is rebuilt in the migration's transaction, rows copied in
 * rowid order (same pattern as `REPORTS_V2_MIGRATION`); no trigger or index names the table. Pinned
 * by `__tests__/backlog-plan-migration.test.ts`. The slice is taken from `SCHEMA` so the two never drift.
 */
export const BACKLOG_V4_MIGRATION = `
  ALTER TABLE backlog_items RENAME TO backlog_items_v3;
  ${SCHEMA.slice(
    SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS backlog_items ('),
    SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS mission_actions ('),
  ).replace('IF NOT EXISTS backlog_items', 'backlog_items')}
  INSERT INTO backlog_items (id, mission_id, version_id, milestone_id, source_kind, source_ref, title,
    body_md, kind, rank, state, decision_event_id, goal_id, created_at, updated_at)
    SELECT id, mission_id, version_id, milestone_id, source_kind, source_ref, title,
    body_md, kind, rank, state, decision_event_id, goal_id, created_at, updated_at
    FROM backlog_items_v3 ORDER BY rowid;
  DROP TABLE backlog_items_v3;
`;

const V3_TRIGGERS = [
  'mission_actions_no_delete',
  'mission_actions_no_replace',
  'mission_actions_insert_shape',
  'mission_actions_immutable_cols',
  'mission_actions_settled_frozen',
  'mission_actions_final',
  'mission_actions_transition',
  'mission_reservations_no_delete',
  'mission_reservations_no_replace',
  'mission_reservations_immutable_cols',
  'mission_reservations_final',
];
const V3_INDEXES = [
  'idx_mission_actions_mission',
  'idx_mission_actions_state',
  'idx_mission_reservations_scope',
];

/**
 * Indexes and triggers of v3. The database, not the ledger code, refuses: a DELETE; a reused id or
 * idempotency key (INSERT OR REPLACE and ON CONFLICT included); an insert that is not an `intent`, or
 * whose audit event does not exist in the same mission, or whose reservation is another mission's; a
 * change to the identity columns (rowid too); any change to cost, result or finish time once the row
 * left `intent`; any change to a `failed | undone | undo_failed | unresolved` row; an illegal state
 * move. The same for reservations: no delete or replace, `spent | released` are final, amount, day,
 * mission, holder and creation time never change. Pinned by `__tests__/action-immutable.test.ts` and
 * `__tests__/reservations.test.ts`.
 *
 * Installed by `BASELINE_SCHEMA` on a FRESH db only, and by `migrateActionsV3` (inside the migration
 * transaction) on an existing one. Never by the baseline on a v1/v2 db: the baseline runs outside the
 * migration transaction, so triggers naming v3 columns would stay on a still-v2 table when the
 * migration fails or the db is rolled back to a v2 build, and break its writes. Pinned by
 * `__tests__/actions-v3-migration.test.ts`, "a failed migration leaves a v2 db untouched".
 */
export const V3_OBJECTS = `
  CREATE INDEX IF NOT EXISTS idx_mission_actions_mission ON mission_actions(mission_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_mission_actions_state ON mission_actions(state, created_at);
  CREATE INDEX IF NOT EXISTS idx_mission_actions_reservation ON mission_actions(reservation_id);
  CREATE INDEX IF NOT EXISTS idx_mission_reservations_scope ON mission_reservations(mission_id, day, state);
  CREATE TRIGGER IF NOT EXISTS mission_actions_no_delete BEFORE DELETE ON mission_actions
    BEGIN SELECT RAISE(ABORT, 'mission action is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS mission_actions_no_replace BEFORE INSERT ON mission_actions
    WHEN EXISTS (SELECT 1 FROM mission_actions WHERE id = NEW.id)
      OR (NEW.idempotency_key IS NOT NULL
        AND EXISTS (SELECT 1 FROM mission_actions WHERE idempotency_key = NEW.idempotency_key))
    BEGIN SELECT RAISE(ABORT, 'mission action already exists'); END;
  CREATE TRIGGER IF NOT EXISTS mission_actions_insert_shape BEFORE INSERT ON mission_actions
    WHEN NEW.state <> 'intent'
      OR NOT EXISTS (SELECT 1 FROM mission_events WHERE id = NEW.event_id AND mission_id = NEW.mission_id)
      OR (NEW.reservation_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM mission_reservations WHERE id = NEW.reservation_id AND mission_id = NEW.mission_id))
    BEGIN SELECT RAISE(ABORT, 'mission action must be an intent with its event'); END;
  CREATE TRIGGER IF NOT EXISTS mission_actions_immutable_cols BEFORE UPDATE ON mission_actions
    WHEN NEW.id IS NOT OLD.id OR NEW.rowid IS NOT OLD.rowid OR NEW.mission_id IS NOT OLD.mission_id
      OR NEW.goal_id IS NOT OLD.goal_id OR NEW.attempt_n IS NOT OLD.attempt_n
      OR NEW.tool_call_id IS NOT OLD.tool_call_id
      OR NEW.action_class IS NOT OLD.action_class OR NEW.target IS NOT OLD.target
      OR NEW.reversible IS NOT OLD.reversible OR NEW.undo_recipe_json IS NOT OLD.undo_recipe_json
      OR NEW.event_id IS NOT OLD.event_id OR NEW.idempotency_key IS NOT OLD.idempotency_key
      OR NEW.parent_action_id IS NOT OLD.parent_action_id OR NEW.tool_name IS NOT OLD.tool_name
      OR NEW.created_at IS NOT OLD.created_at OR NEW.reservation_id IS NOT OLD.reservation_id
      OR NEW.holder_pid IS NOT OLD.holder_pid OR NEW.holder_token IS NOT OLD.holder_token
    BEGIN SELECT RAISE(ABORT, 'mission action columns are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS mission_actions_settled_frozen BEFORE UPDATE ON mission_actions
    WHEN OLD.state <> 'intent'
      AND (NEW.cost_usd IS NOT OLD.cost_usd OR NEW.result_json IS NOT OLD.result_json
        OR NEW.finished_at IS NOT OLD.finished_at OR NEW.reconcile_attempts IS NOT OLD.reconcile_attempts
        OR NEW.last_reconcile_at IS NOT OLD.last_reconcile_at OR NEW.heartbeat_at IS NOT OLD.heartbeat_at)
    BEGIN SELECT RAISE(ABORT, 'settled mission action is frozen'); END;
  CREATE TRIGGER IF NOT EXISTS mission_actions_final BEFORE UPDATE ON mission_actions
    WHEN OLD.state IN ('failed','undone','undo_failed','unresolved')
    BEGIN SELECT RAISE(ABORT, 'mission action is final'); END;
  CREATE TRIGGER IF NOT EXISTS mission_actions_transition BEFORE UPDATE ON mission_actions
    WHEN (OLD.state = 'intent' AND NEW.state NOT IN ('intent','done','failed','unresolved'))
      OR (OLD.state = 'done' AND NEW.state NOT IN ('done','undone','undo_failed'))
    BEGIN SELECT RAISE(ABORT, 'illegal mission action transition'); END;
  CREATE TRIGGER IF NOT EXISTS mission_reservations_no_delete BEFORE DELETE ON mission_reservations
    BEGIN SELECT RAISE(ABORT, 'mission reservation is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS mission_reservations_no_replace BEFORE INSERT ON mission_reservations
    WHEN EXISTS (SELECT 1 FROM mission_reservations WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'mission reservation already exists'); END;
  CREATE TRIGGER IF NOT EXISTS mission_reservations_immutable_cols BEFORE UPDATE ON mission_reservations
    WHEN NEW.id IS NOT OLD.id OR NEW.rowid IS NOT OLD.rowid OR NEW.mission_id IS NOT OLD.mission_id
      OR NEW.day IS NOT OLD.day OR NEW.reserved_usd IS NOT OLD.reserved_usd
      OR NEW.holder IS NOT OLD.holder OR NEW.created_at IS NOT OLD.created_at
      OR NEW.holder_pid IS NOT OLD.holder_pid OR NEW.holder_token IS NOT OLD.holder_token
    BEGIN SELECT RAISE(ABORT, 'mission reservation columns are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS mission_reservations_final BEFORE UPDATE ON mission_reservations
    WHEN OLD.state IN ('spent','released')
    BEGIN SELECT RAISE(ABORT, 'mission reservation is final'); END;
`;

/** Tables only: what an existing (v1 or v2) db runs before its migrations. */
export const BASELINE_TABLES = SCHEMA;
/** What a fresh db runs: the tables, then the v3 objects. */
export const BASELINE_SCHEMA = SCHEMA + V3_OBJECTS;

const ACTIONS_V3_TABLE = SCHEMA.slice(
  SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS mission_actions ('),
  SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS mission_events ('),
).replace('IF NOT EXISTS mission_actions', 'mission_actions');

const V2_ACTION_COLS = `id, mission_id, goal_id, attempt_n, tool_call_id, tool_name, action_class, target,
  reversible, undo_recipe_json, state, cost_usd, parent_action_id, event_id, created_at, finished_at`;

type Exec = { exec(sql: string): unknown; prepare(sql: string): { all(): unknown[] } };

/**
 * v3 (runs inside `migrate`'s per-step transaction, safe to run twice): `mission_actions` is rebuilt
 * (its CHECKs gain `git_push`, `git_merge` and `unresolved`; it gains `idempotency_key UNIQUE`,
 * `result_json`, the reconcile, reservation, holder and heartbeat columns; SQLite cannot alter a CHECK
 * or add a UNIQUE column), copying every row in rowid order with `heartbeat_at = created_at`;
 * `mission_reservations` gains `state`, `spent_usd`, `holder_pid`, `holder_token`; then `V3_OBJECTS`
 * go on. Unreleased on this branch, so v3 was extended in place: a dev db stamped v3 by an earlier
 * build of this branch must be recreated. Pinned by `__tests__/actions-v3-migration.test.ts`.
 */
export function migrateActionsV3(db: Exec): void {
  const cols = (table: string): string[] =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols('mission_actions').includes('idempotency_key')) {
    for (const t of V3_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${t}`);
    for (const i of V3_INDEXES) db.exec(`DROP INDEX IF EXISTS ${i}`);
    db.exec(`ALTER TABLE mission_actions RENAME TO mission_actions_v2;
      ${ACTIONS_V3_TABLE}
      INSERT INTO mission_actions (${V2_ACTION_COLS}, heartbeat_at)
        SELECT ${V2_ACTION_COLS}, created_at FROM mission_actions_v2 ORDER BY rowid;
      DROP TABLE mission_actions_v2;`);
  }
  if (!cols('mission_reservations').includes('state')) {
    db.exec(`ALTER TABLE mission_reservations ADD COLUMN state TEXT NOT NULL DEFAULT 'held'
      CHECK (state IN ('held','spent','released'));
      ALTER TABLE mission_reservations ADD COLUMN spent_usd REAL CHECK (spent_usd IS NULL OR spent_usd >= 0);
      ALTER TABLE mission_reservations ADD COLUMN holder_pid INTEGER;
      ALTER TABLE mission_reservations ADD COLUMN holder_token TEXT;`);
  }
  db.exec(V3_OBJECTS);
}
