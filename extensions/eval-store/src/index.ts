import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database, { migrate } from '@ethosagent/sqlite';
import {
  type AttemptDbRow,
  type AttemptOutcome,
  type AttemptSource,
  type EvalRunStatus,
  type EvalSplit,
  type EvalTaskStatus,
  type EvalTrigger,
  parseAttemptRow,
  parseRunRow,
  parseTaskStatusRow,
  type RunDbRow,
  type TaskStatusDbRow,
} from './rows';
import { EVAL_STORE_MIGRATIONS, EVAL_STORE_SCHEMA_VERSION, SCHEMA } from './schema';

export type {
  AttemptOutcome,
  AttemptSource,
  EvalRunStatus,
  EvalSplit,
  EvalTaskStatus,
  EvalTrigger,
} from './rows';

/** Matches `ResolvedRunSpec['trigger']` in eval-harness (structural EvalResultSink). */
export type RunTrigger = EvalTrigger;

export interface NewRunRow {
  runId: string;
  trigger: RunTrigger;
  plannedAttempts: number;
  budgetUsd: number;
  startedAt: number;
}

export interface RunStartMeta {
  specJson?: string;
  fingerprintJson?: string;
  fingerprintKey?: string;
}

export interface AttemptRow {
  attemptId: string;
  runId: string;
  suiteId: string;
  taskId: string;
  split: EvalSplit;
  /** Task source kind (`task.manifest.source.kind`); the runner must populate `source`. */
  source?: AttemptSource;
  attempt: number;
  outcome: AttemptOutcome;
  score: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  graderCostUsd: number;
  latencyMs: number;
  toolCalls: number;
  infraRetries: number;
  escalations: number;
  seed: number;
  checkerDetail: string;
  /** Ignored for storage unless paired with a real on-disk artefact. */
  finalText?: string;
  artefactPath?: string;
  createdAt: number;
}

export interface RunFinish {
  status: Exclude<EvalRunStatus, 'running'>;
  spentUsd: number;
  graderCostUsd: number;
  completedAttempts: number;
  infraErrorRate: number;
  finishedAt: number;
  /** The run summary to store as `summary_json` (`runEvalSuite`'s `RunSummary`). Absent → counts only. */
  summaryJson?: string;
}

export interface EvalRunRow {
  runId: string;
  trigger: RunTrigger;
  status: EvalRunStatus;
  specJson: string;
  fingerprintJson: string;
  fingerprintKey: string;
  budgetUsd: number;
  spentUsd: number;
  graderCostUsd: number;
  plannedAttempts: number;
  startedAt: number;
  finishedAt?: number;
  summaryJson?: string;
}

export interface EvalAttemptRow {
  attemptId: string;
  runId: string;
  suiteId: string;
  taskId: string;
  split: EvalSplit;
  source?: AttemptSource;
  attempt: number;
  outcome: AttemptOutcome;
  score: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  toolCalls: number;
  infraRetries: number;
  escalations?: number;
  seed: number;
  checkerDetail: string;
  artefactPath?: string;
  createdAt: number;
}

export interface TrendPoint {
  runId: string;
  startedAt: number;
  passRate: number;
  rowid: number;
}

export interface TaskStatusRow {
  taskId: string;
  status: EvalTaskStatus;
  reason: string;
  since: number;
  updatedAt: number;
}

export interface LatestRunOptions {
  status?: 'valid';
  trigger?: RunTrigger;
}

export interface AttemptFilter {
  split?: EvalSplit;
  taskId?: string;
}

/**
 * The read side of `evals.db` for every consumer (plan 02, "Interfaces offered
 * to other plans"); writes stay with `SuiteRunner` and `analyzeRun`.
 * `SQLiteEvalStore` implements it (pinned by `__tests__/score-reader.test.ts`).
 */
export interface EvalScoreReader {
  latestRun(suiteId: string, opts?: LatestRunOptions): EvalRunRow | null;
  run(runId: string): EvalRunRow | null;
  attempts(runId: string, filter?: AttemptFilter): EvalAttemptRow[];
  trend(suiteId: string, limit: number): TrendPoint[];
  taskStatus(taskId: string): TaskStatusRow | null;
}

export interface SQLiteEvalStoreOptions {
  now?: () => number;
}

/** `<dataDir>/evals/evals.db` — single owner path (plan D14). */
export function evalsDbPath(dataDir: string): string {
  return join(dataDir, 'evals', 'evals.db');
}

function toRunRow(db: RunDbRow): EvalRunRow {
  return {
    runId: db.run_id,
    trigger: db.trigger,
    status: db.status,
    specJson: db.spec_json,
    fingerprintJson: db.fingerprint_json,
    fingerprintKey: db.fingerprint_key,
    budgetUsd: db.budget_usd,
    spentUsd: db.spent_usd,
    graderCostUsd: db.grader_cost_usd,
    plannedAttempts: db.planned_attempts,
    startedAt: db.started_at,
    ...(db.finished_at !== null ? { finishedAt: db.finished_at } : {}),
    ...(db.summary_json !== null ? { summaryJson: db.summary_json } : {}),
  };
}

function toAttemptRow(db: AttemptDbRow): EvalAttemptRow {
  return {
    attemptId: db.attempt_id,
    runId: db.run_id,
    suiteId: db.suite_id,
    taskId: db.task_id,
    split: db.split,
    ...(db.source !== null ? { source: db.source } : {}),
    attempt: db.attempt,
    outcome: db.outcome,
    score: db.score,
    inputTokens: db.input_tokens,
    outputTokens: db.output_tokens,
    costUsd: db.cost_usd,
    latencyMs: db.latency_ms,
    toolCalls: db.tool_calls,
    infraRetries: db.infra_retries,
    ...(db.escalations !== null ? { escalations: db.escalations } : {}),
    seed: db.seed,
    checkerDetail: db.checker_detail,
    ...(db.artefact_path !== null ? { artefactPath: db.artefact_path } : {}),
    createdAt: db.created_at,
  };
}

function toTaskStatus(db: TaskStatusDbRow): TaskStatusRow {
  return {
    taskId: db.task_id,
    status: db.status,
    reason: db.reason,
    since: db.since,
    updatedAt: db.updated_at,
  };
}

function attemptCountMeetsCoverage(attemptCount: number, plannedAttempts: number): boolean {
  if (plannedAttempts <= 0) return attemptCount > 0;
  // Integer ratio: count/planned >= 0.8  <=>  count*5 >= planned*4 (no CAST truncate).
  return attemptCount * 5 >= plannedAttempts * 4;
}

function isValidCompletedRun(
  status: EvalRunStatus,
  attemptCount: number,
  planned: number,
): boolean {
  if (status === 'completed') return attemptCountMeetsCoverage(attemptCount, planned);
  if (status === 'budget_stopped') return attemptCountMeetsCoverage(attemptCount, planned);
  return false;
}

type Stmt = ReturnType<Database.Database['prepare']>;

/**
 * Durable eval run history (`<dataDir>/evals/evals.db`). `synchronous = FULL`
 * so a power cut cannot roll back spent attempts (plan D14; pinned by
 * `__tests__/durability.test.ts`).
 */
export class SQLiteEvalStore implements EvalScoreReader {
  readonly db: Database.Database;
  private readonly runMeta = new Map<string, RunStartMeta>();

  private readonly stmts: {
    insertRunIgnore: Stmt;
    finishRun: Stmt;
    insertAttemptIgnore: Stmt;
    attemptsForRun: Stmt;
    runById: Stmt;
    countAttempts: Stmt;
    trendRuns: Stmt;
    existingAttempts: Stmt;
    trendStats: Stmt;
    taskStatus: Stmt;
    latestRunCandidates: Stmt;
  };

  constructor(dbPath: string, _options: SQLiteEvalStoreOptions = {}) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('busy_timeout = 5000');
    migrate(this.db, {
      name: 'eval-store',
      targetVersion: EVAL_STORE_SCHEMA_VERSION,
      baseline: SCHEMA,
      migrations: EVAL_STORE_MIGRATIONS,
    });

    this.stmts = {
      insertRunIgnore: this.db.prepare(`
        INSERT OR IGNORE INTO eval_runs (
          run_id, trigger, status, spec_json, fingerprint_json, fingerprint_key,
          budget_usd, planned_attempts, started_at
        ) VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?)
      `),
      finishRun: this.db.prepare(`
        UPDATE eval_runs SET
          status = ?,
          spent_usd = ?,
          grader_cost_usd = ?,
          finished_at = ?,
          summary_json = ?
        WHERE run_id = ?
      `),
      insertAttemptIgnore: this.db.prepare(`
        INSERT OR IGNORE INTO eval_attempts (
          attempt_id, run_id, suite_id, task_id, split, source, attempt, outcome, score,
          input_tokens, output_tokens, cost_usd, latency_ms, tool_calls, infra_retries,
          escalations, seed, checker_detail, artefact_path, created_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
      `),
      attemptsForRun: this.db.prepare(
        `SELECT * FROM eval_attempts WHERE run_id = ? ORDER BY created_at ASC, rowid ASC`,
      ),
      runById: this.db.prepare('SELECT * FROM eval_runs WHERE run_id = ?'),
      countAttempts: this.db.prepare(
        'SELECT COUNT(*) AS count FROM eval_attempts WHERE run_id = ?',
      ),
      latestRunCandidates: this.db.prepare(`
        SELECT r.* FROM eval_runs r
        WHERE EXISTS (
          SELECT 1 FROM eval_attempts a
          WHERE a.run_id = r.run_id AND a.suite_id = ?
        )
        AND r.status IN ('completed', 'budget_stopped')
        ORDER BY r.started_at DESC, r.rowid DESC
      `),
      trendRuns: this.db.prepare(`
        SELECT * FROM (
          SELECT r.run_id, r.started_at, r.rowid AS rowid
          FROM eval_runs r
          WHERE r.status IN ('completed', 'budget_stopped')
            AND EXISTS (
              SELECT 1 FROM eval_attempts a WHERE a.run_id = r.run_id AND a.suite_id = ?
            )
            AND (
              SELECT COUNT(*) FROM eval_attempts c WHERE c.run_id = r.run_id
            ) * 5 >= r.planned_attempts * 4
          ORDER BY r.started_at DESC, r.rowid DESC
          LIMIT ?
        ) ORDER BY started_at ASC, rowid ASC
      `),
      existingAttempts: this.db.prepare(
        'SELECT task_id, attempt FROM eval_attempts WHERE run_id = ? ORDER BY task_id ASC, attempt ASC, rowid ASC',
      ),
      trendStats: this.db.prepare(
        `SELECT
           SUM(CASE WHEN outcome = 'pass' THEN 1 ELSE 0 END) AS passes,
           COUNT(*) AS total
         FROM eval_attempts
         WHERE run_id = ? AND suite_id = ? AND outcome != 'infra_error'`,
      ),
      taskStatus: this.db.prepare('SELECT * FROM eval_task_status WHERE task_id = ?'),
    };
  }

  /** Optional metadata wiring sets before `startRun` (fingerprints, full spec). */
  setRunMeta(runId: string, meta: RunStartMeta): void {
    this.runMeta.set(runId, meta);
  }

  startRun(row: NewRunRow & RunStartMeta): void {
    const inline = row;
    const cached = this.runMeta.get(row.runId);
    const specJson = inline.specJson ?? cached?.specJson ?? '{}';
    const fingerprintJson = inline.fingerprintJson ?? cached?.fingerprintJson ?? '{}';
    const fingerprintKey = inline.fingerprintKey ?? cached?.fingerprintKey ?? row.runId;
    this.stmts.insertRunIgnore.run(
      row.runId,
      row.trigger,
      specJson,
      fingerprintJson,
      fingerprintKey,
      row.budgetUsd,
      row.plannedAttempts,
      row.startedAt,
    );
  }

  recordAttempt(row: AttemptRow): void {
    this.stmts.insertAttemptIgnore.run(
      row.attemptId,
      row.runId,
      row.suiteId,
      row.taskId,
      row.split,
      row.source ?? null,
      row.attempt,
      row.outcome,
      row.score,
      row.inputTokens,
      row.outputTokens,
      row.costUsd,
      row.latencyMs,
      row.toolCalls,
      row.infraRetries,
      row.escalations,
      row.seed,
      row.checkerDetail,
      row.artefactPath ?? null,
      row.createdAt,
    );
  }

  finishRun(runId: string, fin: RunFinish): void {
    const summary =
      fin.summaryJson ??
      JSON.stringify({
        completedAttempts: fin.completedAttempts,
        infraErrorRate: fin.infraErrorRate,
      });
    this.stmts.finishRun.run(
      fin.status,
      fin.spentUsd,
      fin.graderCostUsd,
      fin.finishedAt,
      summary,
      runId,
    );
  }

  run(runId: string): EvalRunRow | null {
    const parsed = parseRunRow(this.stmts.runById.get(runId));
    return parsed ? toRunRow(parsed) : null;
  }

  attempts(runId: string, filter?: AttemptFilter): EvalAttemptRow[] {
    const rows = this.stmts.attemptsForRun.all(runId);
    const out: EvalAttemptRow[] = [];
    for (const raw of rows) {
      const parsed = parseAttemptRow(raw);
      if (!parsed) continue;
      if (filter?.split !== undefined && parsed.split !== filter.split) continue;
      if (filter?.taskId !== undefined && parsed.task_id !== filter.taskId) continue;
      out.push(toAttemptRow(parsed));
    }
    return out;
  }

  latestRun(suiteId: string, opts?: LatestRunOptions): EvalRunRow | null {
    if (opts?.status === 'valid') {
      const rows = this.stmts.latestRunCandidates.all(suiteId);
      for (const raw of rows) {
        const parsed = parseRunRow(raw);
        if (!parsed) continue;
        if (opts.trigger !== undefined && parsed.trigger !== opts.trigger) continue;
        const countRow = this.stmts.countAttempts.get(parsed.run_id);
        const count = isRecord(countRow) && typeof countRow.count === 'number' ? countRow.count : 0;
        if (!isValidCompletedRun(parsed.status, count, parsed.planned_attempts)) continue;
        return toRunRow(parsed);
      }
      return null;
    }
    const raw = this.db
      .prepare(
        `SELECT r.* FROM eval_runs r
         WHERE EXISTS (SELECT 1 FROM eval_attempts a WHERE a.run_id = r.run_id AND a.suite_id = ?)
         ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`,
      )
      .get(suiteId);
    const parsed = parseRunRow(raw);
    return parsed ? toRunRow(parsed) : null;
  }

  trend(suiteId: string, limit: number): TrendPoint[] {
    const rows = this.stmts.trendRuns.all(suiteId, limit);
    const out: TrendPoint[] = [];
    for (const raw of rows) {
      if (!isRecord(raw)) continue;
      if (!isString(raw.run_id) || !isInt(raw.started_at) || !isInt(raw.rowid)) continue;
      const runId = raw.run_id;
      const stats = this.stmts.trendStats.get(runId, suiteId);
      let passRate = 0;
      if (isRecord(stats) && typeof stats.total === 'number' && stats.total > 0) {
        const passes = typeof stats.passes === 'number' ? stats.passes : 0;
        passRate = passes / stats.total;
      }
      out.push({
        runId,
        startedAt: raw.started_at,
        passRate,
        rowid: raw.rowid,
      });
    }
    return out;
  }

  /** `(taskId, attempt)` pairs already recorded for a run, for resume. */
  existingAttempts(runId: string): Array<{ taskId: string; attempt: number }> {
    const out: Array<{ taskId: string; attempt: number }> = [];
    for (const raw of this.stmts.existingAttempts.all(runId)) {
      if (!isRecord(raw) || !isString(raw.task_id) || !isInt(raw.attempt)) continue;
      out.push({ taskId: raw.task_id, attempt: raw.attempt });
    }
    return out;
  }

  taskStatus(taskId: string): TaskStatusRow | null {
    const parsed = parseTaskStatusRow(this.stmts.taskStatus.get(taskId));
    return parsed ? toTaskStatus(parsed) : null;
  }

  close(): void {
    this.db.close();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}
