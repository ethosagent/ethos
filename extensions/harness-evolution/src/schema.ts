// archive.db schema (plan 05 "Data model"). Every table is STRICT, pinned by
// `__tests__/store.test.ts` ("STRICT tables"). The baseline is idempotent (`IF NOT EXISTS`).

// v2: partial index `idx_eval_train_complete` (the alpha lookups). The baseline creates it on an
// existing v1 file (`migrate` always execs it), so no migration step is needed.
// v3: `runs.tasks_path` / `runs.expected_path` (nullable): the eval suite files a run was given, so
// `send` can re-resolve the suite a held-out win was measured on without `--tasks/--expected`. Existing
// v2 files get the columns from `EVOLUTION_ARCHIVE_MIGRATIONS[3]`.
export const EVOLUTION_ARCHIVE_VERSION = 3;

export const EVOLUTION_ARCHIVE_MIGRATIONS: Record<
  number,
  (db: { exec(sql: string): void }) => void
> = {
  3: (db) => {
    db.exec(
      'ALTER TABLE runs ADD COLUMN tasks_path TEXT; ALTER TABLE runs ADD COLUMN expected_path TEXT;',
    );
  },
};

export const EVOLUTION_ARCHIVE_SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, personality_id TEXT NOT NULL, epoch_root_id TEXT NOT NULL,
  context_hash TEXT NOT NULL, seed INTEGER NOT NULL, config_json TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, stop_reason TEXT
    CHECK (stop_reason IN ('generations','budget','patience','aborted','error') OR stop_reason IS NULL),
  cost_usd REAL NOT NULL DEFAULT 0,
  tasks_path TEXT, expected_path TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS generations (
  run_id TEXT NOT NULL REFERENCES runs(id), n INTEGER NOT NULL,
  parent_ids TEXT NOT NULL,
  children INTEGER NOT NULL, admitted INTEGER NOT NULL, cost_usd REAL NOT NULL,
  mutator_cost_usd REAL NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
  PRIMARY KEY (run_id, n)
) STRICT;

CREATE TABLE IF NOT EXISTS variants (
  id TEXT PRIMARY KEY,
  personality_id TEXT NOT NULL,
  parent_id TEXT REFERENCES variants(id),
  epoch INTEGER NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('live','mutation','restore')),
  manifest_json TEXT NOT NULL,
  op_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('root','admitted','rejected','invalid','deferred')),
  status_reason TEXT,
  tool_bucket INTEGER, prompt_bucket INTEGER, static_prompt_bytes INTEGER,
  run_id TEXT REFERENCES runs(id), generation INTEGER,
  promotion_state TEXT NOT NULL DEFAULT 'none'
    CHECK (promotion_state IN ('none','pending','promoted','rejected','rolled_back','stale')),
  candidate_id TEXT, created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_variants_pid ON variants(personality_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_variants_parent ON variants(parent_id);

CREATE TABLE IF NOT EXISTS evaluations (
  id TEXT PRIMARY KEY, variant_id TEXT NOT NULL REFERENCES variants(id),
  context_hash TEXT NOT NULL, split TEXT NOT NULL CHECK (split IN ('train','heldout')),
  stage TEXT NOT NULL CHECK (stage IN ('smoke','full','reanchor','heldout')),
  suite_version TEXT NOT NULL, n INTEGER NOT NULL, mean_score REAL NOT NULL,
  passes INTEGER NOT NULL, verified_share REAL NOT NULL, cost_usd REAL NOT NULL,
  stopped_by TEXT NOT NULL, created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_eval_variant ON evaluations(variant_id, context_hash, split, created_at);
CREATE INDEX IF NOT EXISTS idx_eval_train_complete ON evaluations(variant_id, context_hash, created_at)
  WHERE split = 'train' AND stopped_by = 'complete';

CREATE TABLE IF NOT EXISTS task_scores (
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id), task_id TEXT NOT NULL,
  score REAL NOT NULL CHECK (score >= 0 AND score <= 1), passed INTEGER NOT NULL,
  verified INTEGER NOT NULL, method TEXT NOT NULL, cost_usd REAL NOT NULL,
  flags TEXT NOT NULL DEFAULT '[]',
  feedback TEXT,
  PRIMARY KEY (evaluation_id, task_id)
) STRICT;

CREATE TABLE IF NOT EXISTS heldout_queries (
  id TEXT PRIMARY KEY, personality_id TEXT NOT NULL, suite_version TEXT NOT NULL,
  variant_id TEXT NOT NULL, live_variant_id TEXT NOT NULL, evaluation_id TEXT NOT NULL,
  wins INTEGER NOT NULL, reasons TEXT NOT NULL, created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_heldout_version ON heldout_queries(personality_id, suite_version);

CREATE TABLE IF NOT EXISTS clade_counts (
  variant_id TEXT PRIMARY KEY REFERENCES variants(id),
  descendants INTEGER NOT NULL DEFAULT 0, admitted_descendants INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS live_pointer (
  personality_id TEXT PRIMARY KEY, variant_id TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
`;
