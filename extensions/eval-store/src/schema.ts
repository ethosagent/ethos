import type Database from '@ethosagent/sqlite';

export const EVAL_STORE_SCHEMA_VERSION = 2;

/**
 * `eval_runs` DDL. One source for the baseline and for migration 2's rebuild, so
 * a fresh db and a migrated db carry the same CHECKs (pinned by
 * `__tests__/migration-v2.test.ts`).
 */
function evalRunsDdl(table: string, ifNotExists: string): string {
  return `CREATE TABLE ${ifNotExists}${table} (
    run_id TEXT PRIMARY KEY,
    trigger TEXT NOT NULL CHECK (trigger IN ('cli','nightly','weekly','monthly','api')),
    status TEXT NOT NULL CHECK (status IN ('running','completed','budget_stopped','invalid','failed')),
    spec_json TEXT NOT NULL,
    fingerprint_json TEXT NOT NULL,
    fingerprint_key TEXT NOT NULL,
    budget_usd REAL NOT NULL,
    spent_usd REAL NOT NULL DEFAULT 0,
    grader_cost_usd REAL NOT NULL DEFAULT 0,
    planned_attempts INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    summary_json TEXT
  ) STRICT;`;
}

export const SCHEMA = `
  ${evalRunsDdl('eval_runs', 'IF NOT EXISTS ')}

  CREATE TABLE IF NOT EXISTS eval_attempts (
    attempt_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES eval_runs(run_id),
    suite_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    split TEXT NOT NULL CHECK (split IN ('train','heldout')),
    source TEXT CHECK (source IN ('authored','templated','mined','public')),
    attempt INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('pass','fail','timeout','budget_exceeded','infra_error','agent_error')),
    score REAL NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cost_usd REAL NOT NULL,
    latency_ms INTEGER NOT NULL,
    tool_calls INTEGER NOT NULL,
    infra_retries INTEGER NOT NULL,
    escalations INTEGER,
    seed INTEGER NOT NULL,
    checker_detail TEXT NOT NULL,
    artefact_path TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (run_id, task_id, attempt)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS eval_attempts_task ON eval_attempts(task_id, created_at);

  CREATE TABLE IF NOT EXISTS eval_task_status (
    task_id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('active','flaky','saturated','retired')),
    reason TEXT NOT NULL,
    since INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS eval_alerts (
    alert_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    baseline_run_id TEXT NOT NULL,
    suite_id TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('soft','hard')),
    delta REAL NOT NULL,
    ci_low REAL NOT NULL,
    ci_high REAL NOT NULL,
    changed_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
`;

/**
 * Migration 2 (plan 02b O10): `eval_runs.trigger` gains `monthly`. SQLite cannot
 * alter a CHECK, so the table is rebuilt. The migration harness runs this inside
 * one transaction (packages/sqlite `migrate`). `defer_foreign_keys` postpones
 * the check on `eval_attempts.run_id` to COMMIT. The rows go to a temp table
 * first and are re-inserted into the recreated `eval_runs`: the re-insert is what
 * clears the violations the DROP's implicit DELETE counted (a DROP then RENAME
 * would leave them standing). A rename of the old table is not used, because it
 * would rewrite the child FK to point at the old name. Pinned by
 * `__tests__/migration-v2.test.ts` (rows and rowids intact, `foreign_key_check` empty;
 * `trend` and `latestRun` tie-break on rowid).
 */
function migrateToV2(db: Database.Database): void {
  db.pragma('defer_foreign_keys = ON');
  db.exec(`
    CREATE TEMP TABLE eval_runs_old AS SELECT rowid AS rid, * FROM eval_runs;
    DROP TABLE eval_runs;
    ${evalRunsDdl('eval_runs', '')}
    INSERT INTO eval_runs (rowid, run_id, trigger, status, spec_json, fingerprint_json, fingerprint_key, budget_usd, spent_usd, grader_cost_usd, planned_attempts, started_at, finished_at, summary_json)
    SELECT rid, run_id, trigger, status, spec_json, fingerprint_json, fingerprint_key, budget_usd, spent_usd, grader_cost_usd, planned_attempts, started_at, finished_at, summary_json FROM eval_runs_old;
    DROP TABLE eval_runs_old;
  `);
}

export const EVAL_STORE_MIGRATIONS: Record<number, (db: Database.Database) => void> = {
  2: migrateToV2,
};
