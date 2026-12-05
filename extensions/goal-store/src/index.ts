import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from '@ethosagent/sqlite';
import type {
  ApprovalTier,
  CreateGoalInput,
  EvidenceKind,
  EvidenceRow,
  Goal,
  GoalAttempt,
  GoalCheckDraft,
  GoalCheckLock,
  GoalEvent,
  GoalEventType,
  GoalReviewKind,
  GoalReviewRecord,
  GoalReviewVia,
  GoalStatus,
  GoalStore,
  GoalVerificationStore,
  LockPayload,
  VerificationLevel,
  VerifierSpec,
} from '@ethosagent/types';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const SCHEMA = `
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

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

interface GoalRow {
  id: string;
  user_id: string;
  personality_id: string;
  origin: string;
  source_session: string | null;
  title: string;
  goal_text: string;
  acceptance_criteria: string | null;
  status: string;
  max_attempts: number | null;
  max_cost_usd: number | null;
  deadline: string | null;
  output_md: string | null;
  output_partial: string | null;
  error_text: string | null;
  started_at: number;
  completed_at: number | null;
  resume_count: number;
  turn_count: number | null;
  tool_count: number | null;
  token_count: number | null;
  cost_usd: number | null;
  max_tool_calls_per_turn: number | null;
  allow_dangerous_tool_calls: number | null;
  max_recovery_attempts: number | null;
  max_identical_tool_calls: number | null;
  plan_md: string | null;
  verification_level: string | null;
  verify: number | null;
}

interface GoalAttemptRow {
  id: string;
  goal_id: string;
  n: number;
  session_key: string;
  output_md: string | null;
  artifacts: string | null;
  verdict: string | null;
  strategy_used: string | null;
  cost_usd: number | null;
  trace_id: string | null;
  started_at: number;
  completed_at: number | null;
}

interface GoalEventRow {
  id: number;
  goal_id: string;
  seq: number;
  event_type: string;
  payload: string;
  created_at: number;
}

// ---------------------------------------------------------------------------
// Row mappers
// ---------------------------------------------------------------------------

function rowToGoal(r: GoalRow): Goal {
  return {
    id: r.id,
    userId: r.user_id,
    personalityId: r.personality_id,
    origin: r.origin,
    sourceSession: r.source_session,
    title: r.title,
    goalText: r.goal_text,
    acceptanceCriteria: r.acceptance_criteria ? JSON.parse(r.acceptance_criteria) : null,
    planMd: r.plan_md,
    status: r.status as GoalStatus,
    maxAttempts: r.max_attempts ?? 3,
    maxCostUsd: r.max_cost_usd,
    deadline: r.deadline,
    outputMd: r.output_md,
    outputPartial: r.output_partial,
    errorText: r.error_text,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    resumeCount: r.resume_count,
    turnCount: r.turn_count,
    toolCount: r.tool_count,
    tokenCount: r.token_count,
    costUsd: r.cost_usd,
    maxToolCallsPerTurn: r.max_tool_calls_per_turn ?? undefined,
    maxIdenticalToolCalls: r.max_identical_tool_calls ?? undefined,
    allowDangerousToolCalls: r.allow_dangerous_tool_calls === 1,
    maxRecoveryAttempts: r.max_recovery_attempts ?? undefined,
    verificationLevel: (r.verification_level as VerificationLevel | null) ?? null,
    verify: r.verify === null || r.verify === undefined ? null : r.verify === 1,
  };
}

interface DraftRow {
  goal_id: string;
  rev: number;
  spec_json: string;
  draft_sha256: string;
  drafted_by: string;
  notes: string | null;
  created_at: number;
}

interface LockRow {
  goal_id: string;
  payload_json: string;
  payload_sha256: string;
  approved_by: string;
  approved_via: string;
  tier: string;
  approved_at: number;
}

interface EvidenceDbRow {
  id: string;
  goal_id: string;
  attempt_n: number | null;
  criterion_id: string | null;
  kind: string;
  producer: string;
  content_sha256: string;
  bytes: number;
  mime: string;
  redacted: number;
  truncated: number;
  created_at: number;
  purged_at: number | null;
}

interface ReviewRow {
  kind: string;
  note: string;
  decided_by: string;
  via: string;
  attempt_n: number | null;
  decided_at: number;
}

function rowToDraft(r: DraftRow): GoalCheckDraft {
  return {
    goalId: r.goal_id,
    rev: r.rev,
    spec: JSON.parse(r.spec_json) as VerifierSpec,
    draftSha256: r.draft_sha256,
    draftedBy: r.drafted_by as GoalCheckDraft['draftedBy'],
    notes: r.notes,
    createdAt: r.created_at,
  };
}

function rowToLock(r: LockRow): GoalCheckLock {
  return {
    goalId: r.goal_id,
    payload: JSON.parse(r.payload_json) as LockPayload,
    payloadSha256: r.payload_sha256,
    approvedBy: r.approved_by,
    approvedVia: r.approved_via as GoalReviewVia,
    tier: r.tier as ApprovalTier,
    approvedAt: r.approved_at,
  };
}

function rowToEvidence(r: EvidenceDbRow): EvidenceRow {
  return {
    id: r.id,
    goalId: r.goal_id,
    attemptN: r.attempt_n,
    criterionId: r.criterion_id,
    kind: r.kind as EvidenceKind,
    producer: r.producer as EvidenceRow['producer'],
    contentSha256: r.content_sha256,
    bytes: r.bytes,
    mime: r.mime,
    redacted: r.redacted === 1,
    truncated: r.truncated === 1,
    createdAt: r.created_at,
    purgedAt: r.purged_at,
  };
}

function rowToAttempt(r: GoalAttemptRow): GoalAttempt {
  return {
    id: r.id,
    goalId: r.goal_id,
    n: r.n,
    sessionKey: r.session_key,
    outputMd: r.output_md,
    artifacts: r.artifacts ? JSON.parse(r.artifacts) : null,
    verdict: r.verdict ? JSON.parse(r.verdict) : null,
    strategyUsed: (r.strategy_used ?? 'first') as GoalAttempt['strategyUsed'],
    costUsd: r.cost_usd,
    traceId: r.trace_id,
    startedAt: r.started_at,
    completedAt: r.completed_at,
  };
}

function rowToEvent(r: GoalEventRow): GoalEvent {
  return {
    id: r.id,
    goalId: r.goal_id,
    seq: r.seq,
    eventType: r.event_type as GoalEventType,
    payload: JSON.parse(r.payload) as Record<string, unknown>,
    createdAt: r.created_at,
  };
}

// ---------------------------------------------------------------------------
// ID helpers
// ---------------------------------------------------------------------------

function shortId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 16);
}

function newGoalId(): string {
  return `g_${shortId()}`;
}

function newAttemptId(): string {
  return `ga_${shortId()}`;
}

function newEvidenceId(): string {
  return `ev_${shortId()}`;
}

/**
 * Canonical JSON for hashing a creator-supplied spec: object keys sorted by
 * UTF-16 code unit, no whitespace, strings and keys NFC-normalised,
 * `undefined` keys dropped. goal-store must not depend on goal-verifier, so
 * this is a private copy; `goal-verifier/src/canonical.ts` (Task B2) must
 * produce identical output, pinned by a test in B2.
 */
function stableStringify(value: unknown): string {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('stableStringify: non-finite number is not canonicalisable');
  }
  if (value === null || typeof value !== 'object') {
    return typeof value === 'string'
      ? JSON.stringify(value.normalize('NFC'))
      : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => [k.normalize('NFC'), v] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Thrown by `lockChecks` when the goal already has a lock row (locks are write-once). */
export class GoalAlreadyLockedError extends Error {
  constructor(readonly goalId: string) {
    super(`goal ${goalId} already has locked checks`);
    this.name = 'GoalAlreadyLockedError';
  }
}

/** Thrown by `lockChecks({ requireStatus })` when the goal is no longer in that status. */
export class GoalStatusChangedError extends Error {
  readonly code = 'goal_status_changed';
  constructor(
    readonly goalId: string,
    readonly expected: GoalStatus,
    readonly actual: GoalStatus | null,
  ) {
    super(`goal ${goalId} is ${actual ?? 'missing'}, not ${expected}`);
    this.name = 'GoalStatusChangedError';
  }
}

const TERMINAL_STATUSES = "('completed', 'exhausted', 'failed', 'cancelled')";

// ---------------------------------------------------------------------------
// Status writes
// ---------------------------------------------------------------------------

type StatusExtra = Parameters<GoalStore['updateStatus']>[2];

/** The SET list (and its values, in order) for a status write plus `extra`. */
export function statusAssignments(
  status: GoalStatus,
  extra: StatusExtra,
): { sets: string[]; values: unknown[] } {
  const sets: string[] = ['status = ?'];
  const values: unknown[] = [status];
  const columns = [
    ['outputMd', 'output_md'],
    ['outputPartial', 'output_partial'],
    ['errorText', 'error_text'],
    ['completedAt', 'completed_at'],
    ['turnCount', 'turn_count'],
    ['toolCount', 'tool_count'],
    ['tokenCount', 'token_count'],
    ['costUsd', 'cost_usd'],
    ['planMd', 'plan_md'],
    ['verificationLevel', 'verification_level'],
  ] as const;
  for (const [key, column] of columns) {
    const value = extra?.[key];
    if (value !== undefined) {
      sets.push(`${column} = ?`);
      values.push(value);
    }
  }
  return { sets, values };
}

// ---------------------------------------------------------------------------
// SQLiteGoalStore
// ---------------------------------------------------------------------------

export class SQLiteGoalStore implements GoalStore, GoalVerificationStore {
  protected readonly db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    // One goals.db is shared cross-process (every loop builds a runner against
    // it — see the lease below). An explicit busy timeout makes concurrent
    // writes wait instead of throwing SQLITE_BUSY: a losing `resumeGoal` must
    // report `false`, not a thrown "database is locked". Pinned by
    // __tests__/lease.test.ts ("a peer process holding the write lock").
    this.db.pragma('busy_timeout = 5000');

    // Version check — refuse to open a DB whose schema is newer than this code.
    const versionRows = this.db.pragma('user_version') as Array<{ user_version: number }>;
    const currentVersion = versionRows[0]?.user_version ?? 0;
    // 7 is accepted: unshipped interim builds stamped it for "6 + the lease
    // columns" (see below), and it is re-stamped to 6.
    if (currentVersion > 7) {
      throw new Error(
        `goal-store: database user_version=${currentVersion} is newer than code (6); refusing to open to avoid downgrade`,
      );
    }

    this.db.exec(SCHEMA);

    // v1 → v2: add max_tool_calls_per_turn to pre-existing STRICT goals tables.
    // The table_info check makes the ALTER idempotent (fresh DBs already have it
    // from CREATE TABLE).
    if (currentVersion < 2) {
      const cols = this.db.pragma('table_info(goals)') as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'max_tool_calls_per_turn')) {
        this.db.exec('ALTER TABLE goals ADD COLUMN max_tool_calls_per_turn INTEGER');
      }
    }

    // v2 → v3: add allow_dangerous_tool_calls. Idempotent via table_info; runs
    // for both fresh-from-v1 and existing-v2 databases.
    if (currentVersion < 3) {
      const cols = this.db.pragma('table_info(goals)') as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'allow_dangerous_tool_calls')) {
        this.db.exec('ALTER TABLE goals ADD COLUMN allow_dangerous_tool_calls INTEGER');
      }
    }

    // v3 → v4: add max_recovery_attempts. Idempotent via table_info.
    if (currentVersion < 4) {
      const cols = this.db.pragma('table_info(goals)') as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'max_recovery_attempts')) {
        this.db.exec('ALTER TABLE goals ADD COLUMN max_recovery_attempts INTEGER');
      }
    }

    // v4 → v5: add max_identical_tool_calls. Idempotent via table_info.
    if (currentVersion < 5) {
      const cols = this.db.pragma('table_info(goals)') as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'max_identical_tool_calls')) {
        this.db.exec('ALTER TABLE goals ADD COLUMN max_identical_tool_calls INTEGER');
      }
    }

    // v5 → v6: add plan_md (the mandatory planning phase's plan). Idempotent via table_info.
    if (currentVersion < 6) {
      const cols = this.db.pragma('table_info(goals)') as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'plan_md')) {
        this.db.exec('ALTER TABLE goals ADD COLUMN plan_md TEXT');
      }
    }

    // Rule: an ADDITIVE NULLABLE column does not bump user_version. Every
    // older build refuses a database stamped newer than itself, and all of
    // them tolerate an extra nullable column (INSERTs name their columns;
    // reads map `SELECT *` field by field), so a bump would only lock older
    // CLIs/desktops sharing ~/.ethos out of goals.db. Such columns are added
    // on every open, idempotently, whatever the stamp says. Pinned by
    // __tests__/lease.test.ts ("lease columns are additive").
    //
    // The ownership lease (`lease_owner`, `heartbeat_at`) that
    // `interruptStale` / `resumeGoal` read. Rows written by older code keep
    // both NULL and are handled by the unleased rule in `interruptStale`.
    const cols = this.db.pragma('table_info(goals)') as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'lease_owner')) {
      this.db.exec('ALTER TABLE goals ADD COLUMN lease_owner TEXT');
    }
    if (!cols.some((c) => c.name === 'heartbeat_at')) {
      this.db.exec('ALTER TABLE goals ADD COLUMN heartbeat_at INTEGER');
    }
    // The honest label on a terminal goal (`GoalRunner.judgeAttempt`); NULL on older rows.
    if (!cols.some((c) => c.name === 'verification_level')) {
      this.db.exec('ALTER TABLE goals ADD COLUMN verification_level TEXT');
    }
    // The creator's verify flag (1 / 0); NULL = decide by the size threshold.
    if (!cols.some((c) => c.name === 'verify')) {
      this.db.exec('ALTER TABLE goals ADD COLUMN verify INTEGER');
    }

    // 6 is the schema version. Re-stamping an interim 7 makes the file
    // openable by the shipped builds again; the columns stay (harmless to them).
    if (currentVersion !== 6) {
      this.db.pragma('user_version = 6');
    }
  }

  create(input: CreateGoalInput): Goal {
    const id = newGoalId();
    const now = Date.now();
    const acceptanceCriteria = input.acceptanceCriteria
      ? JSON.stringify(input.acceptanceCriteria)
      : null;

    // Hash first: a spec that cannot be canonicalised must fail before any write.
    const draftSha256 = input.verifierSpec
      ? createHash('sha256').update(stableStringify(input.verifierSpec)).digest('hex')
      : null;

    // One transaction: the goal row and its creator draft land together or not at all.
    const insert = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO goals
         (id, user_id, personality_id, origin, source_session, title, goal_text,
          acceptance_criteria, status, max_attempts, max_cost_usd, deadline,
          started_at, resume_count, max_tool_calls_per_turn, allow_dangerous_tool_calls, max_recovery_attempts,
          max_identical_tool_calls, verify)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.userId,
          input.personalityId,
          input.origin,
          input.sourceSession ?? null,
          input.title,
          input.goalText,
          acceptanceCriteria,
          'running',
          input.maxAttempts ?? 3,
          input.maxCostUsd ?? null,
          input.deadline ?? null,
          now,
          0,
          input.maxToolCallsPerTurn ?? null,
          input.allowDangerousToolCalls ? 1 : 0,
          input.maxRecoveryAttempts ?? null,
          input.maxIdenticalToolCalls ?? null,
          input.verify === undefined || input.verify === null ? null : input.verify ? 1 : 0,
        );

      if (input.verifierSpec && draftSha256) {
        this.saveDraft({
          goalId: id,
          spec: input.verifierSpec,
          draftSha256,
          draftedBy: 'creator',
          notes: null,
        });
      }
    });
    insert.immediate();

    const goal = this.get(id);
    if (!goal) throw new Error(`create: inserted goal ${id} not found`);
    return goal;
  }

  get(id: string): Goal | null {
    const row = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as GoalRow | undefined;
    return row ? rowToGoal(row) : null;
  }

  list(opts?: { userId?: string; status?: GoalStatus; limit?: number }): Goal[] {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (opts?.userId !== undefined) {
      conditions.push('user_id = ?');
      values.push(opts.userId);
    }
    if (opts?.status !== undefined) {
      conditions.push('status = ?');
      values.push(opts.status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = opts?.limit ?? -1;

    const rows = this.db
      .prepare(`SELECT * FROM goals ${where} ORDER BY started_at DESC LIMIT ?`)
      .all(...values, limit) as GoalRow[];
    return rows.map(rowToGoal);
  }

  updateStatus(id: string, status: GoalStatus, extra?: StatusExtra): void {
    const { sets, values } = statusAssignments(status, extra);
    const result = this.db
      .prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id = ?`)
      .run(...values, id);
    if (result.changes === 0) {
      throw new Error(`updateStatus: goal ${id} not found`);
    }
  }

  /**
   * The executing run's status write: applied only while `owner` (that run's
   * lease) still holds the goal — or nobody does — and the goal is not
   * `cancelled`. A cancel, from this process or another, is therefore never
   * overwritten by the run it stopped; and a run superseded by a resume, on
   * this runner or another, cannot write over the run that replaced it. One
   * conditional UPDATE, so a cancel cannot land between a check and the write.
   * Returns whether the write applied. Pinned by __tests__/lease.test.ts and
   * goal-runner's __tests__/cancel-lease.test.ts.
   */
  updateRunStatus(id: string, owner: string, status: GoalStatus, extra?: StatusExtra): boolean {
    const { sets, values } = statusAssignments(status, extra);
    const result = this.db
      .prepare(
        `UPDATE goals SET ${sets.join(', ')}
         WHERE id = ? AND status != 'cancelled' AND (lease_owner IS NULL OR lease_owner = ?)`,
      )
      .run(...values, id, owner);
    return result.changes === 1;
  }

  appendEvent(goalId: string, eventType: GoalEventType, payload: Record<string, unknown>): void {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM goal_events WHERE goal_id = ?')
        .get(goalId) as { max_seq: number };
      const nextSeq = maxRow.max_seq + 1;
      this.db
        .prepare(
          `INSERT INTO goal_events (goal_id, seq, event_type, payload, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(goalId, nextSeq, eventType, JSON.stringify(payload), now);
    });
    tx();
  }

  getEvents(goalId: string): GoalEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM goal_events WHERE goal_id = ? ORDER BY seq ASC')
      .all(goalId) as GoalEventRow[];
    return rows.map(rowToEvent);
  }

  saveAttempt(attempt: Omit<GoalAttempt, 'id'>): GoalAttempt {
    const id = newAttemptId();
    const artifacts = attempt.artifacts ? JSON.stringify(attempt.artifacts) : null;
    const verdict = attempt.verdict ? JSON.stringify(attempt.verdict) : null;

    this.db
      .prepare(
        `INSERT INTO goal_attempts
         (id, goal_id, n, session_key, output_md, artifacts, verdict,
          strategy_used, cost_usd, trace_id, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        attempt.goalId,
        attempt.n,
        attempt.sessionKey,
        attempt.outputMd ?? null,
        artifacts,
        verdict,
        attempt.strategyUsed,
        attempt.costUsd ?? null,
        attempt.traceId ?? null,
        attempt.startedAt,
        attempt.completedAt ?? null,
      );

    const row = this.db.prepare('SELECT * FROM goal_attempts WHERE id = ?').get(id) as
      | GoalAttemptRow
      | undefined;
    if (!row) throw new Error(`saveAttempt: inserted attempt ${id} not found`);
    return rowToAttempt(row);
  }

  updateAttempt(
    goalId: string,
    n: number,
    patch: Partial<Pick<GoalAttempt, 'verdict' | 'outputMd' | 'costUsd' | 'completedAt'>>,
  ): void {
    const sets: string[] = [];
    const values: unknown[] = [];

    if (patch.verdict !== undefined) {
      sets.push('verdict = ?');
      values.push(patch.verdict ? JSON.stringify(patch.verdict) : null);
    }
    if (patch.outputMd !== undefined) {
      sets.push('output_md = ?');
      values.push(patch.outputMd);
    }
    if (patch.costUsd !== undefined) {
      sets.push('cost_usd = ?');
      values.push(patch.costUsd);
    }
    if (patch.completedAt !== undefined) {
      sets.push('completed_at = ?');
      values.push(patch.completedAt);
    }

    if (sets.length === 0) return;

    values.push(goalId, n);
    const result = this.db
      .prepare(`UPDATE goal_attempts SET ${sets.join(', ')} WHERE goal_id = ? AND n = ?`)
      .run(...values);
    if (result.changes === 0) {
      throw new Error(`updateAttempt: attempt n=${n} for goal ${goalId} not found`);
    }
  }

  getAttempts(goalId: string): GoalAttempt[] {
    const rows = this.db
      .prepare('SELECT * FROM goal_attempts WHERE goal_id = ? ORDER BY n ASC')
      .all(goalId) as GoalAttemptRow[];
    return rows.map(rowToAttempt);
  }

  incrementResumeCount(id: string): void {
    const result = this.db
      .prepare('UPDATE goals SET resume_count = resume_count + 1 WHERE id = ?')
      .run(id);
    if (result.changes === 0) {
      throw new Error(`incrementResumeCount: goal ${id} not found`);
    }
  }

  // -------------------------------------------------------------------------
  // Ownership lease — the job-store heartbeat + reclaimStale model, for goals.
  // The executing RUN claims a goal and refreshes `heartbeat_at` while it is
  // live; `interruptStale` takes only goals whose lease went quiet, so a runner
  // booting beside another live runner leaves that runner's goals alone. The
  // owner string identifies one run, not one runner (goal-runner leases as
  // `<runnerId>:<runSeq>`), so a run superseded by a resume — even on the same
  // runner — fails every check below once the new run has claimed the goal.
  // Pinned by __tests__/lease.test.ts.
  // -------------------------------------------------------------------------

  /** Take (or retake) the lease on a goal: `owner` is now the run executing it. */
  claimGoal(goalId: string, owner: string): void {
    this.db
      .prepare('UPDATE goals SET lease_owner = ?, heartbeat_at = ? WHERE id = ?')
      .run(owner, Date.now(), goalId);
  }

  /**
   * Resume a goal for the run `owner`, atomically: from `failed`, `cancelled`
   * or `interrupted` only, it becomes `running`, its resume count goes up and
   * `owner` takes the lease — all in one conditional UPDATE, so of two
   * processes resuming the same goal exactly one wins and the other gets
   * false. A run that was still unwinding from the previous attempt holds a
   * superseded lease and stands down at its next check. Pinned by
   * __tests__/lease.test.ts ("resumeGoal").
   */
  resumeGoal(goalId: string, owner: string): boolean {
    return this.resumeFrom(goalId, owner, ['failed', 'cancelled', 'interrupted'], true);
  }

  /**
   * Resume a goal parked in `awaiting_approval` for the run `owner`, atomically: `running`, lease
   * taken, in ONE conditional UPDATE. A second call (or any other status) gets false, so approval
   * resumes a goal at most once. Deliberately NOT part of `resumeGoal`: the generic `resume` must
   * never be able to run a goal that still awaits approval. Pinned by goal-runner
   * __tests__/approval-park.test.ts.
   */
  resumeAwaitingApproval(goalId: string, owner: string): boolean {
    return this.resumeFrom(goalId, owner, ['awaiting_approval'], false);
  }

  protected resumeFrom(
    goalId: string,
    owner: string,
    from: readonly GoalStatus[],
    bumpResume: boolean,
  ): boolean {
    const marks = from.map(() => '?').join(', ');
    const result = this.db
      .prepare(
        `UPDATE goals
         SET status = 'running', ${bumpResume ? 'resume_count = resume_count + 1,' : ''}
             lease_owner = ?, heartbeat_at = ?
         WHERE id = ? AND status IN (${marks})`,
      )
      .run(owner, Date.now(), goalId, ...from);
    return result.changes === 1;
  }

  /**
   * The run `owner` parks its goal on a person: `awaiting_approval` and the lease dropped in ONE
   * UPDATE, so no heartbeat-less lease is ever visible. Refused (false) once the goal is cancelled
   * or another run holds it.
   */
  parkGoal(goalId: string, owner: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE goals SET status = 'awaiting_approval', lease_owner = NULL, heartbeat_at = NULL
         WHERE id = ? AND status != 'cancelled' AND lease_owner = ?`,
      )
      .run(goalId, owner);
    return result.changes === 1;
  }

  /** Cancel a goal ONLY while it is parked in `awaiting_approval`; false for any other status. */
  cancelAwaitingApproval(goalId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE goals SET status = 'cancelled', completed_at = ?
         WHERE id = ? AND status = 'awaiting_approval'`,
      )
      .run(Date.now(), goalId);
    return result.changes === 1;
  }

  /**
   * Refresh `owner`'s lease, and report whether the run should go on: false when
   * the goal was `cancelled` (by anyone) or another run holds the lease now.
   * A beat from a run that does not hold the lease changes nothing — it
   * neither revives nor takes over someone else's.
   */
  heartbeatGoal(goalId: string, owner: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE goals SET heartbeat_at = ?
         WHERE id = ? AND lease_owner = ? AND status != 'cancelled'`,
      )
      .run(Date.now(), goalId, owner);
    return result.changes === 1;
  }

  /**
   * Mark `interrupted` every active goal (planning / running / judging /
   * retrying) whose lease is older than `staleMs`, and return their ids.
   * `needs_clarification` is parked on a person, not executing, and is never
   * taken — the same reason job-store's sweep skips `blocked`.
   *
   * A goal with NO lease (a row written before the lease columns existed, or
   * one created but not yet started) counts as orphaned only once its last
   * sign of life — the newer of `started_at` and its latest event — is older
   * than `staleMs`: a pre-lease runner still driving it writes events, and a
   * just-created row has not reached `startGoal` yet. One UPDATE, so a beat
   * cannot land between the check and the write.
   *
   * Limitation: a heartbeat is wall-clock, so a live runner whose host slept
   * longer than `staleMs` looks dead to a peer that sweeps before its next
   * beat, and the goal is marked `interrupted`. The lease is not taken over:
   * that run's next beat still succeeds and its next status write
   * (`updateRunStatus`, owner unchanged) puts the goal back — unless someone
   * resumes the `interrupted` goal first, in which case the resumed run's new
   * lease wins and the sleeper stands down at its next check.
   */
  interruptStale(staleMs: number, now: number = Date.now()): string[] {
    const threshold = now - staleMs;
    const rows = this.db
      .prepare(
        `UPDATE goals SET status = 'interrupted'
         WHERE status IN ('planning', 'running', 'judging', 'retrying')
           AND (
             (heartbeat_at IS NOT NULL AND heartbeat_at <= ?)
             OR (
               heartbeat_at IS NULL
               AND MAX(
                 started_at,
                 COALESCE(
                   (SELECT MAX(e.created_at) FROM goal_events e WHERE e.goal_id = goals.id),
                   0
                 )
               ) <= ?
             )
           )
         RETURNING id`,
      )
      .all(threshold, threshold) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  // -------------------------------------------------------------------------
  // GoalVerificationStore — drafts, write-once locks, evidence, reviews.
  // -------------------------------------------------------------------------

  /** Next revision = max(rev) + 1, computed and inserted in one write transaction. */
  saveDraft(input: Omit<GoalCheckDraft, 'rev' | 'createdAt'>): GoalCheckDraft {
    const now = Date.now();
    const tx = this.db.transaction((): number => {
      const row = this.db
        .prepare('SELECT COALESCE(MAX(rev), 0) AS max_rev FROM goal_check_drafts WHERE goal_id = ?')
        .get(input.goalId) as { max_rev: number };
      const rev = row.max_rev + 1;
      this.db
        .prepare(
          `INSERT INTO goal_check_drafts
           (goal_id, rev, spec_json, draft_sha256, drafted_by, notes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.goalId,
          rev,
          JSON.stringify(input.spec),
          input.draftSha256,
          input.draftedBy,
          input.notes,
          now,
        );
      return rev;
    });
    const rev = tx.immediate();
    return { ...input, rev, createdAt: now };
  }

  latestDraft(goalId: string): GoalCheckDraft | null {
    const row = this.db
      .prepare('SELECT * FROM goal_check_drafts WHERE goal_id = ? ORDER BY rev DESC LIMIT 1')
      .get(goalId) as DraftRow | undefined;
    return row ? rowToDraft(row) : null;
  }

  /**
   * Write-once. INSERT-only inside BEGIN IMMEDIATE, with the `checks_locked`
   * event appended (same seq logic as `appendEvent`) in the same transaction:
   * any failure rolls back both. A second lock for the goal throws
   * `GoalAlreadyLockedError`; the `goal_check_locks_no_update` / `_no_delete`
   * triggers refuse raw UPDATE/DELETE. Pinned by verification-store.test.ts
   * ("R1 lock is write-once", "lockChecks appends checks_locked in the same transaction").
   */
  lockChecks(
    lock: Omit<GoalCheckLock, 'approvedAt'>,
    opts?: { requireStatus?: GoalStatus },
  ): GoalCheckLock {
    const approvedAt = Date.now();
    const tx = this.db.transaction(() => {
      if (opts?.requireStatus) {
        // Same IMMEDIATE transaction as the INSERT: a reject or cancel cannot land in between.
        const row = this.db.prepare('SELECT status FROM goals WHERE id = ?').get(lock.goalId) as
          | { status: GoalStatus }
          | undefined;
        if (row?.status !== opts.requireStatus) {
          throw new GoalStatusChangedError(lock.goalId, opts.requireStatus, row?.status ?? null);
        }
      }
      try {
        this.db
          .prepare(
            `INSERT INTO goal_check_locks
             (goal_id, payload_json, payload_sha256, approved_by, approved_via, tier, approved_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            lock.goalId,
            JSON.stringify(lock.payload),
            lock.payloadSha256,
            lock.approvedBy,
            lock.approvedVia,
            lock.tier,
            approvedAt,
          );
      } catch (err) {
        if (
          err instanceof Error &&
          /UNIQUE constraint failed|PRIMARY KEY/i.test(err.message) &&
          this.getLock(lock.goalId)
        ) {
          throw new GoalAlreadyLockedError(lock.goalId);
        }
        throw err;
      }
      this.appendEvent(lock.goalId, 'checks_locked', {
        sha256: lock.payloadSha256,
        approvedBy: lock.approvedBy,
        via: lock.approvedVia,
        tier: lock.tier,
      });
    });
    tx.immediate();
    return { ...lock, approvedAt };
  }

  getLock(goalId: string): GoalCheckLock | null {
    const row = this.db.prepare('SELECT * FROM goal_check_locks WHERE goal_id = ?').get(goalId) as
      | LockRow
      | undefined;
    return row ? rowToLock(row) : null;
  }

  /** Ids of goals that have a lock row; `nonTerminalOnly` drops completed/exhausted/failed/cancelled. */
  listLockedGoalIds(opts?: { nonTerminalOnly?: boolean }): string[] {
    const filter = opts?.nonTerminalOnly ? `AND g.status NOT IN ${TERMINAL_STATUSES}` : '';
    const rows = this.db
      .prepare(
        `SELECT l.goal_id AS id FROM goal_check_locks l
         JOIN goals g ON g.id = l.goal_id
         WHERE 1 = 1 ${filter}
         ORDER BY l.approved_at, l.rowid`,
      )
      .all() as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** Append-only: there is no update or delete path except `markEvidencePurged`. */
  appendEvidence(row: Omit<EvidenceRow, 'id' | 'createdAt' | 'purgedAt'>): EvidenceRow {
    const id = newEvidenceId();
    const createdAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO goal_evidence
         (id, goal_id, attempt_n, criterion_id, kind, producer, content_sha256, bytes, mime,
          redacted, truncated, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        row.goalId,
        row.attemptN,
        row.criterionId,
        row.kind,
        row.producer,
        row.contentSha256,
        row.bytes,
        row.mime,
        row.redacted ? 1 : 0,
        row.truncated ? 1 : 0,
        createdAt,
      );
    return { ...row, id, createdAt, purgedAt: null };
  }

  listEvidence(goalId: string, opts?: { attemptN?: number; criterionId?: string }): EvidenceRow[] {
    const conditions = ['goal_id = ?'];
    const values: unknown[] = [goalId];
    if (opts?.attemptN !== undefined) {
      conditions.push('attempt_n = ?');
      values.push(opts.attemptN);
    }
    if (opts?.criterionId !== undefined) {
      conditions.push('criterion_id = ?');
      values.push(opts.criterionId);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM goal_evidence WHERE ${conditions.join(' AND ')} ORDER BY created_at, rowid`,
      )
      .all(...values) as EvidenceDbRow[];
    return rows.map(rowToEvidence);
  }

  markEvidencePurged(ids: readonly string[], at: number): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare('UPDATE goal_evidence SET purged_at = ? WHERE id = ?');
    this.db.transaction(() => {
      for (const id of ids) stmt.run(at, id);
    })();
  }

  recordReview(goalId: string, attemptN: number | null, r: GoalReviewRecord): void {
    this.db
      .prepare(
        `INSERT INTO goal_reviews (goal_id, attempt_n, kind, note, decided_by, via, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(goalId, attemptN, r.kind, r.note, r.decidedBy, r.via, Date.now());
  }

  listReviews(goalId: string): Array<GoalReviewRecord & { attemptN: number | null; at: number }> {
    const rows = this.db
      .prepare('SELECT * FROM goal_reviews WHERE goal_id = ? ORDER BY decided_at, id')
      .all(goalId) as ReviewRow[];
    return rows.map((r) => ({
      kind: r.kind as GoalReviewKind,
      note: r.note,
      decidedBy: r.decided_by,
      via: r.via as GoalReviewVia,
      attemptN: r.attempt_n,
      at: r.decided_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}
