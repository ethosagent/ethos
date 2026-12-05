import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '@ethosagent/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SQLiteEvalStore } from '../index';
import { EVAL_STORE_SCHEMA_VERSION } from '../schema';

// Migration 2 (plan 02b O10) rebuilds `eval_runs` so its trigger CHECK allows
// `monthly`. SQLite cannot alter a CHECK, so the table is recreated while
// `eval_attempts` holds a foreign key into it.

/** The v1 `eval_runs` and `eval_attempts` DDL, frozen as shipped before v2. */
const V1_DDL = `
  CREATE TABLE eval_runs (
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
  CREATE TABLE eval_attempts (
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
  CREATE INDEX eval_attempts_task ON eval_attempts(task_id, created_at);
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function seedV1(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eval-store-v2-'));
  dirs.push(dir);
  const path = join(dir, 'evals.db');
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(V1_DDL);
  const run = db.prepare(
    `INSERT INTO eval_runs (run_id, trigger, status, spec_json, fingerprint_json, fingerprint_key,
       budget_usd, spent_usd, planned_attempts, started_at, finished_at, summary_json)
     VALUES (?, ?, 'completed', '{}', '{}', 'fp', 3, 1.5, 2, ?, ?, '{"k":1}')`,
  );
  run.run('run-a', 'weekly', 100, 200);
  run.run('run-b', 'cli', 300, 400);
  // A gap in the rowids: a migration that re-numbers them would be caught.
  db.exec("UPDATE eval_runs SET rowid = 10 WHERE run_id = 'run-b'");
  const att = db.prepare(
    `INSERT INTO eval_attempts (attempt_id, run_id, suite_id, task_id, split, source, attempt,
       outcome, score, input_tokens, output_tokens, cost_usd, latency_ms, tool_calls,
       infra_retries, escalations, seed, checker_detail, artefact_path, created_at)
     VALUES (?, ?, 'engineer', ?, 'train', 'authored', 1, 'pass', 1, 10, 5, 0.01, 100, 0, 0, NULL, 7, 'ok', NULL, 1)`,
  );
  att.run('att-1', 'run-a', 'engineer/a');
  att.run('att-2', 'run-a', 'engineer/b');
  att.run('att-3', 'run-b', 'engineer/a');
  db.pragma('user_version = 1');
  db.close();
  return path;
}

function inspect<T>(path: string, fn: (db: Database.Database) => T): T {
  const db = new Database(path);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function userVersion(db: Database.Database): number | undefined {
  const rows = db.pragma('user_version') as Array<{ user_version: number }>;
  return rows[0]?.user_version;
}

describe('eval-store migration v2 (monthly trigger)', () => {
  it('targets schema version 2', () => {
    expect(EVAL_STORE_SCHEMA_VERSION).toBe(2);
  });

  it('migrates a v1 db with runs and attempts, rows and foreign keys intact', () => {
    const path = seedV1();
    const before = inspect(path, (db) => ({
      rowids: db.prepare('SELECT rowid AS rid, run_id FROM eval_runs ORDER BY run_id').all(),
      runs: db.prepare('SELECT * FROM eval_runs ORDER BY run_id').all(),
      attempts: db.prepare('SELECT * FROM eval_attempts ORDER BY attempt_id').all(),
    }));

    new SQLiteEvalStore(path).close();

    inspect(path, (db) => {
      expect(userVersion(db)).toBe(2);
      expect(db.prepare('SELECT * FROM eval_runs ORDER BY run_id').all()).toEqual(before.runs);
      // Trend and latestRun tie-break on rowid, so the migration keeps it.
      expect(
        db.prepare('SELECT rowid AS rid, run_id FROM eval_runs ORDER BY run_id').all(),
      ).toEqual(before.rowids);
      expect(db.prepare('SELECT * FROM eval_attempts ORDER BY attempt_id').all()).toEqual(
        before.attempts,
      );
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
      // The FK still points at eval_runs and the table is still STRICT.
      const fks = db.pragma('foreign_key_list(eval_attempts)') as Array<{ table: string }>;
      expect(fks.map((f) => f.table)).toEqual(['eval_runs']);
      const list = db.pragma('table_list') as Array<{ name: string; strict: number }>;
      expect(list.find((t) => t.name === 'eval_runs')?.strict).toBe(1);
      const idx = db.pragma('index_list(eval_attempts)') as Array<{ name: string }>;
      expect(idx.map((i) => i.name)).toContain('eval_attempts_task');
      expect(
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'eval_runs%'`)
          .all(),
      ).toEqual([{ name: 'eval_runs' }]);
    });
  });

  it('accepts a monthly run after migrating, and still refuses an unknown trigger', () => {
    const path = seedV1();
    const store = new SQLiteEvalStore(path);
    store.startRun({
      runId: 'run-m',
      trigger: 'monthly',
      plannedAttempts: 1,
      budgetUsd: 60,
      startedAt: 500,
    });
    expect(store.run('run-m')?.trigger).toBe('monthly');
    store.close();
    inspect(path, (db) => {
      expect(() =>
        db
          .prepare(
            `INSERT INTO eval_runs (run_id, trigger, status, spec_json, fingerprint_json,
               fingerprint_key, budget_usd, planned_attempts, started_at)
             VALUES ('x', 'yearly', 'running', '{}', '{}', 'k', 1, 1, 1)`,
          )
          .run(),
      ).toThrow(/CHECK/);
    });
  });

  it('records attempts against a run that existed before the migration', () => {
    const path = seedV1();
    const store = new SQLiteEvalStore(path);
    expect(store.attempts('run-a')).toHaveLength(2);
    store.close();
  });

  it('reopening a v2 db is a no-op', () => {
    const path = seedV1();
    new SQLiteEvalStore(path).close();
    const snapshot = () =>
      inspect(path, (db) => ({
        sql: db.prepare(`SELECT name, sql FROM sqlite_master ORDER BY name`).all(),
        runs: db.prepare('SELECT * FROM eval_runs ORDER BY run_id').all(),
        version: userVersion(db),
      }));
    const first = snapshot();
    new SQLiteEvalStore(path).close();
    expect(snapshot()).toEqual(first);
  });

  it('a fresh db is created at v2 and takes monthly', () => {
    const store = new SQLiteEvalStore(':memory:');
    store.startRun({
      runId: 'r',
      trigger: 'monthly',
      plannedAttempts: 1,
      budgetUsd: 1,
      startedAt: 1,
    });
    expect(store.run('r')?.trigger).toBe('monthly');
    store.close();
  });
});
