// SQLite schema of the goal store (STRICT tables; `SQLiteGoalStore` runs it on open).
//
// Split out of index.ts to hold the source-size gate; the text is unchanged.

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS goals (
    id                  TEXT PRIMARY KEY,
    user_id             TEXT NOT NULL,
    personality_id      TEXT NOT NULL,
    origin              TEXT NOT NULL,
    source_session      TEXT,
    title               TEXT NOT NULL,
    goal_text           TEXT NOT NULL,
    acceptance_criteria TEXT,
    status              TEXT NOT NULL DEFAULT 'running',
    max_attempts        INTEGER DEFAULT 3,
    max_cost_usd        REAL,
    deadline            TEXT,
    output_md           TEXT,
    output_partial      TEXT,
    error_text          TEXT,
    started_at          INTEGER NOT NULL,
    completed_at        INTEGER,
    resume_count        INTEGER NOT NULL DEFAULT 0,
    turn_count          INTEGER,
    tool_count          INTEGER,
    token_count         INTEGER,
    cost_usd            REAL,
    max_tool_calls_per_turn INTEGER,
    allow_dangerous_tool_calls INTEGER,
    max_recovery_attempts INTEGER,
    max_identical_tool_calls INTEGER,
    plan_md             TEXT,
    lease_owner         TEXT,
    heartbeat_at        INTEGER,
    verification_level  TEXT,
    verified_sha        TEXT,
    verify              INTEGER
  ) STRICT;

  CREATE TABLE IF NOT EXISTS goal_attempts (
    id            TEXT PRIMARY KEY,
    goal_id       TEXT NOT NULL REFERENCES goals(id),
    n             INTEGER NOT NULL,
    session_key   TEXT NOT NULL,
    output_md     TEXT,
    artifacts     TEXT,
    verdict       TEXT,
    strategy_used TEXT,
    cost_usd      REAL,
    trace_id      TEXT,
    started_at    INTEGER NOT NULL,
    completed_at  INTEGER,
    UNIQUE (goal_id, n)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS goal_events (
    id           INTEGER PRIMARY KEY,
    goal_id      TEXT NOT NULL REFERENCES goals(id),
    seq          INTEGER NOT NULL,
    event_type   TEXT NOT NULL,
    payload      TEXT NOT NULL,
    created_at   INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS goal_events_goal ON goal_events(goal_id, seq);
  CREATE INDEX IF NOT EXISTS goal_attempts_goal ON goal_attempts(goal_id, n);
  CREATE INDEX IF NOT EXISTS goals_user_status ON goals(user_id, status);
  CREATE INDEX IF NOT EXISTS goal_events_type ON goal_events(event_type, goal_id, seq);
  CREATE TABLE IF NOT EXISTS goal_check_drafts (
    goal_id TEXT NOT NULL REFERENCES goals(id), rev INTEGER NOT NULL,
    spec_json TEXT NOT NULL, draft_sha256 TEXT NOT NULL,
    drafted_by TEXT NOT NULL CHECK (drafted_by IN ('agent','creator','operator')),
    notes TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (goal_id, rev)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS goal_check_locks (
    goal_id TEXT PRIMARY KEY REFERENCES goals(id),
    payload_json TEXT NOT NULL, payload_sha256 TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    approved_via TEXT NOT NULL CHECK (approved_via IN ('web','cli','channel','creator','auto_t0')),
    tier TEXT NOT NULL CHECK (tier IN ('T0','T1','T2')), approved_at INTEGER NOT NULL
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS goal_check_locks_no_update BEFORE UPDATE ON goal_check_locks
    BEGIN SELECT RAISE(ABORT, 'goal check lock is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS goal_check_locks_no_delete BEFORE DELETE ON goal_check_locks
    BEGIN SELECT RAISE(ABORT, 'goal check lock is immutable'); END;

  CREATE TABLE IF NOT EXISTS goal_evidence (
    id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), attempt_n INTEGER, criterion_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('check_stdout','check_stderr','junit','diff','manifest','http_response',
      'sql_result','judge_rationale','worker_summary','worker_artifact','screenshot','human_decision','lock_payload','baseline')),
    producer TEXT NOT NULL CHECK (producer IN ('runner','judge','worker','human')),
    content_sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, mime TEXT NOT NULL,
    redacted INTEGER NOT NULL DEFAULT 0, truncated INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, purged_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS goal_evidence_goal ON goal_evidence(goal_id, attempt_n, created_at);
  CREATE INDEX IF NOT EXISTS goal_evidence_hash ON goal_evidence(content_sha256);

  CREATE TABLE IF NOT EXISTS goal_reviews (
    id INTEGER PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), attempt_n INTEGER,
    kind TEXT NOT NULL CHECK (kind IN ('accept','reject','retry','approve_checks','reject_checks','reopen')),
    note TEXT NOT NULL, decided_by TEXT NOT NULL, via TEXT NOT NULL, decided_at INTEGER NOT NULL
  ) STRICT;
  -- P15: a goal is reopened once. Atomic across processes (web-api and CLI share the file).
  CREATE UNIQUE INDEX IF NOT EXISTS goal_reviews_one_reopen ON goal_reviews(goal_id) WHERE kind = 'reopen';
`;
