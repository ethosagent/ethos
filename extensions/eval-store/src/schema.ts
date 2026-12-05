import type Database from '@ethosagent/sqlite';

export const EVAL_STORE_SCHEMA_VERSION = 1;

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS eval_runs (
    run_id TEXT PRIMARY KEY,
    trigger TEXT NOT NULL CHECK (trigger IN ('cli','nightly','weekly','api')),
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
  ) STRICT;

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

export const EVAL_STORE_MIGRATIONS: Record<number, (db: Database.Database) => void> = {};
