// Where `ethos harness send` (and `evolution.send`) finds the eval suite a held-out win was measured
// on: the paths the run that recorded the win was given (`runs.tasks_path`, `runs.expected_path`,
// archive schema v3), so a web send needs no `--tasks/--expected`.

import type { Database } from '@ethosagent/sqlite';
import type { RunRow } from './types';

export interface SuitePaths {
  tasksPath: string;
  expectedPath: string;
}

/**
 * The newest run of the variant's personality that stored paths and started at or before the
 * variant's newest held-out query. Null when no such run stored paths (a suite from a test seam, or
 * a run from before v3). Pinned by `__tests__/store.test.ts` "run suite paths (v3)".
 */
export function suitePathsFor(db: Database, variantId: string): SuitePaths | null {
  const row = db
    .prepare(
      `SELECT r.tasks_path, r.expected_path FROM runs r
       JOIN heldout_queries q ON q.personality_id = r.personality_id AND q.variant_id = ?1
       WHERE r.tasks_path IS NOT NULL AND r.expected_path IS NOT NULL AND r.started_at <= q.created_at
       ORDER BY q.created_at DESC, r.started_at DESC, r.rowid DESC LIMIT 1`,
    )
    .get(variantId);
  if (!row || typeof row.tasks_path !== 'string' || typeof row.expected_path !== 'string') {
    return null;
  }
  return { tasksPath: row.tasks_path, expectedPath: row.expected_path };
}

/** `runs` insert, with the suite paths the run was given (null from a test seam). */
export function insertRun(db: Database, row: RunRow): void {
  db.prepare(
    `INSERT INTO runs (id, personality_id, epoch_root_id, context_hash, seed, config_json, started_at,
       tasks_path, expected_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.personalityId,
    row.epochRootId,
    row.contextHash,
    row.seed,
    row.configJson,
    row.startedAt,
    row.suite?.tasksPath ?? null,
    row.suite?.expectedPath ?? null,
  );
}
