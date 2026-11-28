import { randomUUID } from 'node:crypto';
import { estimateCost } from '@ethosagent/pricing';
import Database, { migrate } from '@ethosagent/sqlite';
import type {
  AgentEvent,
  CompressionEvent,
  KeyValueStore,
  MessagePage,
  MessagePageOptions,
  SearchResult,
  Session,
  SessionFilter,
  SessionStore,
  SessionUsage,
  StoredDecision,
  StoredMessage,
} from '@ethosagent/types';
import { EthosError } from '@ethosagent/types';
import { appendDecisionRow, readDecisionRows, SESSION_DECISIONS_SCHEMA } from './decisions';
import { SqliteKeyValueStore } from './kv-store';
import { readMessagePage } from './message-page';
import { USAGE_LEDGER_SCHEMA } from './usage-ledger';

export {
  AmbiguousPrefixError,
  type ApiKeyRecord,
  type CreateApiKeyInput,
  type CreateApiKeyResult,
  hashApiKey,
  SqliteApiKeyStore,
} from './api-key-store';
export { SQLiteContextLog } from './context-log';
export { type DesktopStepRow, SqliteDesktopSteps } from './desktop-steps';
export {
  classifyIntegrity,
  deepCheckMessagesFts,
  type FtsProbe,
  type IntegrityClass,
  probeMessagesFts,
  rebuildMessagesFts,
} from './fts-health';
export {
  decideMigration,
  type MigrateSessionKeysOptions,
  migrateSessionKeys,
  type SessionKeyMigrationResult,
} from './session-key-migration';
export { type LedgerSpend, SQLiteUsageLedger } from './usage-ledger';
export { SqliteKeyValueStore };

/** One grouped row from {@link SQLiteSessionStore.usageAggregate}. */
export interface UsageAggregateRow {
  key: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCostUsd: number;
  /** Message rows in the group. Ledger rows are counted in `calls`, never here. */
  messages: number;
  /** Usage-ledger rows in the group (background-usage-accounting §6.2). */
  calls: number;
}

/** Session-key prefixes of turns run by background schedulers: the `source`
 *  dimension reports them as `turn:<prefix>`. The ONE place to add a new one. */
const BACKGROUND_TURN_PREFIXES = ['dream', 'cron', 'goal', 'watcher', 'eval', 'replay'] as const;

/** A window's totals over {@link UsageAggregateRow}s, plus the cache hit rate. */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCostUsd: number;
  messages: number;
  calls: number;
  /** Share of billable input served from cache, 0–1. See {@link cacheHitRate}. */
  cacheHitRate: number;
}

/**
 * Cached share of input tokens.
 *
 * Denominator is every token the model read — fresh input, cache reads, and
 * cache writes — because a cache write is input the provider still charged for.
 * Excluding it would make the first turn of a session look like a 0% hit rate
 * on a smaller base and flatter the number thereafter.
 */
export function cacheHitRate(t: {
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}): number {
  const total = t.inputTokens + t.cacheReadTokens + t.cacheCreationTokens;
  return total === 0 ? 0 : t.cacheReadTokens / total;
}

/**
 * Fold aggregate rows into one window's totals — the ONE fold behind both
 * `ethos usage` (apps/ethos/src/commands/usage.ts) and the web `usage.summary`
 * RPC (apps/web-api/src/rpc/usage.ts), so the two cannot report different
 * numbers for the same window. Pinned by apps/web-api's `usage-rpc.test.ts`.
 */
export function summarizeUsageRows(rows: UsageAggregateRow[]): UsageTotals {
  const t = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    estimatedCostUsd: 0,
    messages: 0,
    calls: 0,
  };
  for (const r of rows) {
    t.inputTokens += r.inputTokens;
    t.outputTokens += r.outputTokens;
    t.cacheReadTokens += r.cacheReadTokens;
    t.cacheCreationTokens += r.cacheCreationTokens;
    t.estimatedCostUsd += r.estimatedCostUsd;
    t.messages += r.messages;
    t.calls += r.calls;
  }
  return { ...t, cacheHitRate: cacheHitRate(t) };
}

/** Outcome of {@link SQLiteSessionStore.recomputeMessageCosts}. */
export interface RecomputeCostsResult {
  /** Non-`tool_result` message rows carrying token counts, i.e. rows a cost can be derived for. */
  messagesScanned: number;
  /** Rows whose stored cost differed from the recomputed one and were rewritten. */
  messagesUpdated: number;
  /** Sessions whose derived rollup total had to be rebuilt. */
  sessionsUpdated: number;
  /** Models with no rate — their rows were (re)written as 0. Sorted, unique. */
  unpricedModels: string[];
}

// ---------------------------------------------------------------------------
// SQLiteSessionStore
// WAL mode + FTS5 full-text search via external-content virtual table.
// ---------------------------------------------------------------------------

// v1 baseline schema — the current table/index/FTS5 shape, unchanged. Passed to
// migrate() as the idempotent `CREATE ... IF NOT EXISTS` baseline.
const SESSION_SCHEMA = `
      CREATE TABLE IF NOT EXISTS sessions (
        id                   TEXT PRIMARY KEY,
        key                  TEXT UNIQUE NOT NULL,
        platform             TEXT NOT NULL,
        model                TEXT NOT NULL,
        provider             TEXT NOT NULL,
        personality_id       TEXT,
        parent_session_id    TEXT,
        working_dir          TEXT,
        title                TEXT,
        input_tokens         INTEGER NOT NULL DEFAULT 0,
        output_tokens        INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens    INTEGER NOT NULL DEFAULT 0,
        cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd   REAL NOT NULL DEFAULT 0,
        api_call_count       INTEGER NOT NULL DEFAULT 0,
        compaction_count     INTEGER NOT NULL DEFAULT 0,
        metadata             TEXT,
        created_at           TEXT NOT NULL,
        updated_at           TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_sessions_key ON sessions(key);
      CREATE INDEX IF NOT EXISTS idx_sessions_platform ON sessions(platform);

      CREATE TABLE IF NOT EXISTS messages (
        id           TEXT PRIMARY KEY,
        session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role         TEXT NOT NULL,
        content      TEXT NOT NULL,
        tool_call_id TEXT,
        tool_name    TEXT,
        tool_calls   TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_creation_tokens INTEGER,
        estimated_cost_usd REAL,
        timestamp    TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, timestamp);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        content='messages',
        content_rowid='rowid',
        tokenize='porter ascii'
      );

      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
        INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
      END;

      CREATE TABLE IF NOT EXISTS compressions (
        id                TEXT PRIMARY KEY,
        session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        created_at        TEXT NOT NULL,
        engine_name       TEXT NOT NULL,
        original_count    INTEGER NOT NULL,
        kept_count        INTEGER NOT NULL,
        summary_text      TEXT,
        summary_tokens    INTEGER NOT NULL,
        pre_total_tokens  INTEGER NOT NULL,
        post_total_tokens INTEGER NOT NULL,
        duration_ms       INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_compressions_session ON compressions(session_id, created_at);
    `;

export function createKvStoreFactory(
  dbPath: string,
): ((tool: string, scopeId: string) => KeyValueStore) & { close(): void } {
  const db = new Database(dbPath);
  // sessions.db is shared cross-process (gateway + serve + CLI). An explicit busy
  // timeout makes concurrent opens/writes wait instead of throwing SQLITE_BUSY.
  db.pragma('busy_timeout = 5000');
  db.pragma('journal_mode = WAL');
  SqliteKeyValueStore.migrate(db);
  // `close` releases the one connection every store this factory hands out
  // shares — the composition root that opened it calls it on dispose (F06).
  return Object.assign(
    (tool: string, scopeId: string) => new SqliteKeyValueStore(db, tool, scopeId),
    { close: () => db.close() },
  );
}

/**
 * Post-prune maintenance knobs, sourced from `retention.*` in `~/.ethos/config.yaml`.
 * Absent → today's behavior: `pruneOldSessions` deletes rows and never vacuums.
 */
export interface SQLiteSessionStoreOptions {
  /** Run `VACUUM` after a prune that actually deleted rows. Default false. */
  vacuumAfterPrune?: boolean;
  /** Minimum whole days between two automatic vacuums. Default 0 (every prune). */
  minVacuumIntervalDays?: number;
  /** Test seam for the interval clock. */
  now?: () => number;
  /**
   * Called when a row read degrades (bad JSON column, unparseable timestamp).
   * Fires once per `table:id:column` per store instance. The issue carries ids
   * and column names only, never row content. Pinned by
   * `__tests__/row-tolerance.test.ts`.
   */
  onRowIssue?: (issue: RowIssue) => void;
  /**
   * Names the processes with sessions.db open. Called only after a write has
   * failed with a busy error; a throw or rejection is swallowed so it can never
   * mask the `DB_BUSY` error. Pinned by `__tests__/busy-error.test.ts`.
   */
  describeHolders?: () => Promise<string[]>;
}

/** One field of one row that was read in degraded form. Carries no row content. */
export interface RowIssue {
  table: 'sessions' | 'messages';
  id: string;
  column: 'metadata' | 'tool_calls' | 'content_blocks' | 'created_at' | 'updated_at' | 'timestamp';
  reason: 'invalid_json' | 'invalid_timestamp';
}

type RowIssueSink = (issue: RowIssue) => void;

/** Cap on the per-store dedup set so a long-lived process cannot grow it without bound. */
const ROW_ISSUE_CAP = 1000;

/**
 * The `user_version` this build migrates `sessions.db` to. `ethos sessions repair`
 * reads it to refuse a database written by a newer build (same refusal `migrate()`
 * makes). Pinned by wiring `sessions-repair/__tests__/repair.test.ts`
 * ("a newer user_version is refused").
 */
export const SESSIONS_DB_SCHEMA_VERSION = 1;

/** How long a busy write waits before it fails (the `busy_timeout` pragma, ms). */
const BUSY_TIMEOUT_MS = 5000;

/** `store_meta` key holding the epoch-ms timestamp of the last automatic vacuum. */
const LAST_VACUUM_KEY = 'last_vacuum_at';

/**
 * SQLITE_BUSY (5) / SQLITE_LOCKED (6) and their extended codes (for example
 * 261 BUSY_RECOVERY, 517 BUSY_SNAPSHOT) — a peer holds the lock right now.
 * Masks `& 0xff` like the shim's own `isBusy`. Pinned by
 * `__tests__/busy-error.test.ts`.
 */
export function isSqliteBusy(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { errcode?: unknown }).errcode;
  if (typeof code !== 'number') return false;
  const primary = code & 0xff;
  return primary === 5 || primary === 6;
}

export class SQLiteSessionStore implements SessionStore {
  private readonly db: Database.Database;
  private readonly vacuumAfterPrune: boolean;
  private readonly minVacuumIntervalMs: number;
  private readonly now: () => number;
  private readonly dbPath: string;
  private readonly describeHolders: (() => Promise<string[]>) | undefined;
  /** Per-store dedup (once per table:id:column); undefined when no `onRowIssue` is configured. */
  private readonly noteRowIssue: RowIssueSink | undefined;
  private readonly rowToSession = (r: SessionRow): Session => rowToSession(r, this.noteRowIssue);
  private readonly rowToMessage = (r: MessageRow): StoredMessage =>
    rowToMessage(r, this.noteRowIssue);

  constructor(dbPath: string, opts: SQLiteSessionStoreOptions = {}) {
    this.dbPath = dbPath;
    const onRowIssue = opts.onRowIssue;
    if (onRowIssue) {
      const seen = new Set<string>();
      this.noteRowIssue = (issue) => {
        const key = `${issue.table}:${issue.id}:${issue.column}`;
        if (seen.has(key) || seen.size >= ROW_ISSUE_CAP) return;
        seen.add(key);
        onRowIssue(issue);
      };
    }
    this.describeHolders = opts.describeHolders;
    this.db = new Database(dbPath);
    // sessions.db is shared cross-process (gateway + serve + CLI). An explicit busy
    // timeout makes concurrent opens/writes wait instead of throwing SQLITE_BUSY.
    try {
      this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('foreign_keys = ON');
      // migrate() always ends in `addColumns` under BEGIN IMMEDIATE, so opening
      // the store takes the write lock even on an up-to-date database.
      this.migrate();
    } catch (err) {
      if (!isSqliteBusy(err)) {
        this.db.close();
        throw err;
      }
      // Synchronous constructor: `describeHolders` is async and cannot be
      // awaited here, so holders stay [] and the generic "another Ethos
      // process" wording is used. Pinned by `__tests__/busy-error.test.ts`.
      const busy = this.busyError(err, []);
      this.db.close();
      throw busy;
    }
    this.vacuumAfterPrune = opts.vacuumAfterPrune === true;
    this.minVacuumIntervalMs = Math.max(0, opts.minVacuumIntervalDays ?? 0) * 86_400_000;
    this.now = opts.now ?? Date.now;
  }

  // ---------------------------------------------------------------------------
  // Schema
  // ---------------------------------------------------------------------------

  private migrate(): void {
    // Existing production DBs are at user_version=0: migrate() runs the baseline
    // (all `IF NOT EXISTS`, a no-op on existing tables) then stamps 0→1. No data
    // touched. The FTS5 external-content table and its triggers are carried
    // verbatim inside SESSION_SCHEMA.
    migrate(this.db, {
      name: 'session-sqlite',
      targetVersion: SESSIONS_DB_SCHEMA_VERSION,
      baseline: SESSION_SCHEMA,
      migrations: {},
    });

    // Everything below checks a column and then adds it. sessions.db is opened
    // by gateway and serve at once on first boot (`ethos run-all`), so run the
    // whole block under one write lock: the second process waits (busy_timeout)
    // for the first to commit, then sees the columns and adds nothing. Without
    // it both read "no column" and the loser died on "duplicate column name:
    // kept_from_message_id". Pinned by __tests__/sqlite-session.test.ts
    // ("additive migrations under a peer").
    this.db.transaction(() => this.addColumns()).immediate();
  }

  /** Additive, check-then-ALTER migrations; run only inside `migrate`'s write lock. */
  private addColumns(): void {
    // Additive migration: soft-reference trace_id column on messages.
    // Idempotent — only adds the column when it does not already exist.
    const cols = this.db.pragma('table_info(messages)') as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'trace_id')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN trace_id TEXT');
    }

    // Additive migration: inline vision/document blocks for natively-sent
    // attachments. Held apart from `content` so the FTS5 external-content
    // index never sees base64 payloads — see StoredMessage.contentBlocks.
    if (!cols.some((c) => c.name === 'content_blocks')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN content_blocks TEXT');
    }

    // Additive migration (context_compression Q2): per-session turn counter
    // and the turn of the last compaction, used by the anti-thrashing cooldown.
    const sessCols = this.db.pragma('table_info(sessions)') as Array<{ name: string }>;
    if (!sessCols.some((c) => c.name === 'turn_count')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN turn_count INTEGER NOT NULL DEFAULT 0');
    }
    if (!sessCols.some((c) => c.name === 'last_compaction_turn')) {
      this.db.exec(
        'ALTER TABLE sessions ADD COLUMN last_compaction_turn INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!sessCols.some((c) => c.name === 'pinned')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
    }

    const msgCols = this.db.pragma('table_info(messages)') as Array<{ name: string }>;
    if (!msgCols.some((c) => c.name === 'deleted_at')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN deleted_at TEXT');
    }

    // Additive migration: did this `tool_result` row record a failure?
    // Nullable INTEGER (STRICT has no BOOLEAN): 1 = failed, 0 = succeeded,
    // NULL = never recorded. Deliberately no DEFAULT 0 — a pre-migration row
    // must read back as unknown, not as a success it was never known to be.
    if (!msgCols.some((c) => c.name === 'is_error')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN is_error INTEGER');
    }

    // Additive migration: the provider-counted request split
    // (`TokenUsage.requestTokens`) on assistant rows. Context assembly derives
    // the measured static slice (system + tools) for the next turn's compaction
    // gate from it (Phase 1c, `stages/context-assembly.ts`); without these
    // columns every SQLite-backed turn fell back to an estimate. Nullable
    // INTEGERs, no DEFAULT: NULL is "not measured". No `user_version` bump — an
    // older binary opens the file (the `migrate()` guard only refuses a NEWER
    // version), selects `*` past columns it does not know, and inserts NULL
    // into them. Pinned by `__tests__/request-tokens.test.ts`.
    for (const part of ['system', 'tools', 'messages'] as const) {
      const col = `request_${part}_tokens`;
      if (!msgCols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE messages ADD COLUMN ${col} INTEGER`);
      }
    }

    // Context-compaction Phase 2: watermark boundary. The id of the first
    // stored message kept verbatim after a compaction; drives the cross-turn
    // read-back so a compaction survives past the turn it fired on. Nullable —
    // legacy rows and non-summarizing engines leave it NULL.
    const compCols = this.db.pragma('table_info(compressions)') as Array<{ name: string }>;
    if (!compCols.some((c) => c.name === 'kept_from_message_id')) {
      this.db.exec('ALTER TABLE compressions ADD COLUMN kept_from_message_id TEXT');
    }

    // Additive migration: store-level maintenance metadata. Holds the epoch-ms
    // timestamp of the last automatic VACUUM so `retention.minVacuumIntervalDays`
    // survives a restart — nothing else tracked "when did we last vacuum". Kept
    // out of the v1 baseline so DBs already stamped at user_version=1 get it too.
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT',
    );

    // Additive migration: `listSessions({ parentSessionId })` backs the branch
    // switchers (web sibling list, `/branches`), so it is an index seek, not a
    // table scan. Idempotent; kept out of the v1 baseline for the same reason
    // as store_meta above.
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)');

    // Additive migration (decision-provider-personality §15.5): settled
    // decision rows, cascaded with their session. See ./decisions.ts.
    this.db.exec(SESSION_DECISIONS_SCHEMA);

    // Additive migration (background-usage-accounting D20): the ledger table
    // `usageAggregate` reads. `SQLiteUsageLedger` execs the same idempotent DDL.
    this.db.exec(USAGE_LEDGER_SCHEMA);
  }

  // ---------------------------------------------------------------------------
  // Session CRUD
  // ---------------------------------------------------------------------------

  /** The handle's actual `busy_timeout` (a host or test may have changed it); failure path only. */
  private busyTimeoutMs(): number {
    try {
      const rows = this.db.pragma('busy_timeout') as { timeout: number }[];
      return rows[0]?.timeout ?? BUSY_TIMEOUT_MS;
    } catch {
      return BUSY_TIMEOUT_MS;
    }
  }

  /**
   * Run a synchronous write and translate a busy failure (the
   * `busy_timeout` expired, or a stale snapshot) into `DB_BUSY`. Any other
   * error propagates untouched. Used by the hot write methods only; the
   * maintenance methods keep raw errors. Pinned by `__tests__/busy-error.test.ts`.
   */
  private async run<T>(op: () => T): Promise<T> {
    try {
      return op();
    } catch (err) {
      if (!isSqliteBusy(err)) throw err;
      let holders: string[] = [];
      if (this.describeHolders) {
        try {
          holders = await this.describeHolders();
        } catch {
          // Best effort: naming the holders must never mask the busy error.
          holders = [];
        }
      }
      throw this.busyError(err, holders);
    }
  }

  /** The one `DB_BUSY` builder shared by `run()` and the constructor. */
  private busyError(err: unknown, holders: string[]): EthosError {
    const errcode = (err as { errcode: number }).errcode;
    const waitedMs = this.busyTimeoutMs();
    const named = holders.length > 0 ? holders.join(', ') : 'another Ethos process';
    return new EthosError({
      code: 'DB_BUSY',
      cause: `sessions.db is locked by another process (waited ${waitedMs / 1000}s)`,
      action: `Processes with it open: ${named}. Retry, or stop the one running a long operation (VACUUM, data recompute-costs).`,
      details: { path: this.dbPath, errcode, waitedMs, holders },
    });
  }

  async createSession(data: Omit<Session, 'id' | 'createdAt' | 'updatedAt'>): Promise<Session> {
    const id = randomUUID();
    const now = new Date().toISOString();

    await this.run(() =>
      this.db
        .prepare(
          `INSERT INTO sessions
         (id, key, platform, model, provider, personality_id, parent_session_id, working_dir,
          title, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
          estimated_cost_usd, api_call_count, compaction_count, metadata, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          data.key,
          data.platform,
          data.model,
          data.provider,
          data.personalityId ?? null,
          data.parentSessionId ?? null,
          data.workingDir ?? null,
          data.title ?? null,
          data.usage.inputTokens,
          data.usage.outputTokens,
          data.usage.cacheReadTokens,
          data.usage.cacheCreationTokens,
          data.usage.estimatedCostUsd,
          data.usage.apiCallCount,
          data.usage.compactionCount,
          data.metadata ? JSON.stringify(data.metadata) : null,
          now,
          now,
        ),
    );

    return { ...data, id, createdAt: new Date(now), updatedAt: new Date(now) };
  }

  async getSession(id: string): Promise<Session | null> {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? this.rowToSession(row as SessionRow) : null;
  }

  async getSessionByKey(key: string): Promise<Session | null> {
    const row = this.db.prepare('SELECT * FROM sessions WHERE key = ?').get(key);
    return row ? this.rowToSession(row as SessionRow) : null;
  }

  async updateSession(id: string, patch: Partial<Session>): Promise<void> {
    return this.run(() => this.updateSessionSync(id, patch));
  }

  private updateSessionSync(id: string, patch: Partial<Session>): void {
    const now = new Date().toISOString();
    const sets: string[] = ['updated_at = ?'];
    const values: unknown[] = [now];

    if (patch.title !== undefined) {
      sets.push('title = ?');
      values.push(patch.title);
    }
    if (patch.personalityId !== undefined) {
      // A session's personality is bound at creation and immutable thereafter.
      // Binding an unset one is allowed; re-pointing a bound one never is.
      const bound = (
        this.db.prepare('SELECT personality_id FROM sessions WHERE id = ?').get(id) as
          | { personality_id: string | null }
          | undefined
      )?.personality_id;
      if (bound != null && bound !== patch.personalityId) {
        throw new Error(
          `Session ${id} is bound to personality "${bound}" and cannot be changed to "${patch.personalityId}".`,
        );
      }
      sets.push('personality_id = ?');
      values.push(patch.personalityId);
    }
    if (patch.model !== undefined) {
      sets.push('model = ?');
      values.push(patch.model);
    }
    if (patch.metadata !== undefined) {
      sets.push('metadata = ?');
      values.push(JSON.stringify(patch.metadata));
    }
    if (patch.pinned !== undefined) {
      sets.push('pinned = ?');
      values.push(patch.pinned ? 1 : 0);
    }

    values.push(id);
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  async deleteSession(id: string): Promise<void> {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  async listSessions(
    filter?: SessionFilter & { keyPrefix?: string; excludeKeyPrefixes?: string[] },
  ): Promise<Session[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (filter?.platform) {
      conditions.push('platform = ?');
      values.push(filter.platform);
    }
    // Key prefixes are literal and case-sensitive: an exact `substr`
    // comparison, never LIKE, which folds ASCII case (`Sales` / `sales` are
    // different bots) and reads `%`/`_` as wildcards. Pinned by
    // `__tests__/key-prefix-filter.test.ts`.
    if (filter?.keyPrefix) {
      conditions.push('substr(key, 1, length(?)) = ?');
      values.push(filter.keyPrefix, filter.keyPrefix);
    }
    if (filter?.excludeKeyPrefixes) {
      for (const prefix of filter.excludeKeyPrefixes) {
        conditions.push('substr(key, 1, length(?)) != ?');
        values.push(prefix, prefix);
      }
    }
    if (filter?.personalityId) {
      conditions.push('personality_id = ?');
      values.push(filter.personalityId);
    }
    if (filter?.workingDir) {
      conditions.push('working_dir = ?');
      values.push(filter.workingDir);
    }
    if (filter?.parentSessionId) {
      conditions.push('parent_session_id = ?');
      values.push(filter.parentSessionId);
    }
    if (filter?.since) {
      conditions.push('created_at >= ?');
      values.push(filter.since.toISOString());
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = filter?.limit ?? -1;
    const offset = filter?.offset ?? 0;

    const rows = this.db
      .prepare(
        `SELECT *, rowid AS _row FROM sessions ${where} ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...values, limit, offset);

    return (rows as SessionRow[]).map(this.rowToSession);
  }

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  async appendMessage(data: Omit<StoredMessage, 'id' | 'timestamp'>): Promise<StoredMessage> {
    const id = randomUUID();
    const timestamp = new Date().toISOString();

    await this.run(() =>
      this.db
        .prepare(
          `INSERT INTO messages
         (id, session_id, role, content, tool_call_id, tool_name, tool_calls,
          content_blocks, input_tokens, output_tokens, cache_read_tokens,
          cache_creation_tokens, estimated_cost_usd, request_system_tokens,
          request_tools_tokens, request_messages_tokens, trace_id, is_error, timestamp)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          data.sessionId,
          data.role,
          data.content,
          data.toolCallId ?? null,
          data.toolName ?? null,
          data.toolCalls ? JSON.stringify(data.toolCalls) : null,
          data.contentBlocks ? JSON.stringify(data.contentBlocks) : null,
          data.usage?.inputTokens ?? null,
          data.usage?.outputTokens ?? null,
          data.usage?.cacheReadTokens ?? null,
          data.usage?.cacheCreationTokens ?? null,
          data.usage?.estimatedCostUsd ?? null,
          data.usage?.requestTokens?.system ?? null,
          data.usage?.requestTokens?.tools ?? null,
          data.usage?.requestTokens?.messages ?? null,
          data.traceId ?? null,
          data.isError === undefined ? null : data.isError ? 1 : 0,
          timestamp,
        ),
    );

    return { ...data, id, timestamp: new Date(timestamp) };
  }

  async getMessages(
    sessionId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<StoredMessage[]> {
    // Return most-recent `limit` messages in chronological order
    const offset = options?.offset ?? 0;
    const limit = options?.limit;

    // rowid breaks timestamp ties (insertion order). Must be explicit in SELECT to be visible
    // in the outer query.
    const rows =
      limit !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM (
                 SELECT *, rowid AS _row FROM messages WHERE session_id = ? AND deleted_at IS NULL
                 ORDER BY timestamp DESC, rowid DESC LIMIT ? OFFSET ?
               ) ORDER BY timestamp ASC, _row ASC`,
            )
            .all(sessionId, limit, offset)
        : this.db
            .prepare(
              `SELECT *, rowid AS _row FROM messages WHERE session_id = ? AND deleted_at IS NULL
               ORDER BY timestamp ASC, rowid ASC LIMIT -1 OFFSET ?`,
            )
            .all(sessionId, offset);

    return (rows as MessageRow[]).map(this.rowToMessage);
  }

  async getMessagePage(
    sessionId: string,
    options: MessagePageOptions,
  ): Promise<MessagePage | null> {
    return readMessagePage<MessageRow>(this.db, sessionId, options, this.rowToMessage);
  }

  // ---------------------------------------------------------------------------
  // Decision rows (decision-provider-personality §15.5) — see ./decisions.ts
  // ---------------------------------------------------------------------------

  async appendDecision(
    sessionId: string,
    event: Extract<AgentEvent, { type: 'decision' }>,
  ): Promise<StoredDecision> {
    return this.run(() => appendDecisionRow(this.db, sessionId, event));
  }

  async getDecisions(
    sessionId: string,
    filter?: { toolCallIds?: readonly string[]; traceIds?: readonly string[] },
  ): Promise<StoredDecision[]> {
    return readDecisionRows(this.db, sessionId, filter);
  }

  async updateUsage(sessionId: string, delta: Partial<SessionUsage>): Promise<void> {
    const sets: string[] = ['updated_at = ?'];
    const values: unknown[] = [new Date().toISOString()];

    const colMap: Record<keyof SessionUsage, string> = {
      inputTokens: 'input_tokens',
      outputTokens: 'output_tokens',
      cacheReadTokens: 'cache_read_tokens',
      cacheCreationTokens: 'cache_creation_tokens',
      estimatedCostUsd: 'estimated_cost_usd',
      apiCallCount: 'api_call_count',
      compactionCount: 'compaction_count',
    };

    for (const [key, val] of Object.entries(delta) as [keyof SessionUsage, number][]) {
      const col = colMap[key];
      sets.push(`${col} = ${col} + ?`);
      values.push(val);
    }

    values.push(sessionId);
    await this.run(() =>
      this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values),
    );
  }

  // ---------------------------------------------------------------------------
  // Full-text search via FTS5
  // ---------------------------------------------------------------------------

  async search(
    query: string,
    options?: { limit?: number; sessionId?: string; since?: Date; until?: Date },
  ): Promise<SearchResult[]> {
    const limit = options?.limit ?? 20;
    const safeQuery = escapeFtsQuery(query);

    const conditions: string[] = ['messages_fts MATCH ?', 'm.deleted_at IS NULL'];
    const values: unknown[] = [safeQuery];

    if (options?.sessionId) {
      conditions.push('m.session_id = ?');
      values.push(options.sessionId);
    }
    if (options?.since) {
      conditions.push('m.timestamp >= ?');
      values.push(options.since.toISOString());
    }
    if (options?.until) {
      conditions.push('m.timestamp <= ?');
      values.push(options.until.toISOString());
    }

    // No migration required: the existing idx_messages_session(session_id, timestamp) index covers the new predicate.
    const where = conditions.join(' AND ');
    const rows = this.db
      .prepare(
        `SELECT m.id, m.session_id, m.content, m.timestamp,
                bm25(messages_fts) AS score
         FROM messages_fts
         JOIN messages m ON m.rowid = messages_fts.rowid
         WHERE ${where}
         ORDER BY bm25(messages_fts)
         LIMIT ?`,
      )
      .all(...values, limit) as FtsRow[];

    return rows.map((r) => ({
      sessionId: r.session_id,
      messageId: r.id,
      snippet: extractSnippet(r.content, query),
      score: -r.score, // bm25 returns negative; flip so higher = better
      timestamp: parseDateColumn(r.timestamp, 'messages', r.id, 'timestamp', this.noteRowIssue),
    }));
  }

  // ---------------------------------------------------------------------------
  // Compression events (context_compression F3)
  // ---------------------------------------------------------------------------

  async recordCompression(
    event: Omit<CompressionEvent, 'id' | 'createdAt'>,
  ): Promise<CompressionEvent> {
    const id = randomUUID();
    const createdAt = new Date();
    await this.run(() =>
      this.db
        .prepare(
          `INSERT INTO compressions
         (id, session_id, created_at, engine_name, original_count, kept_count,
          summary_text, kept_from_message_id, summary_tokens, pre_total_tokens,
          post_total_tokens, duration_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          event.sessionId,
          createdAt.toISOString(),
          event.engineName,
          event.originalCount,
          event.keptCount,
          event.summaryText ?? null,
          event.keptFromMessageId ?? null,
          event.summaryTokens,
          event.preTotalTokens,
          event.postTotalTokens,
          event.durationMs,
        ),
    );
    return { ...event, id, createdAt };
  }

  async listCompressions(sessionId: string): Promise<CompressionEvent[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM compressions WHERE session_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionId) as CompressionRow[];
    return rows.map(rowToCompression);
  }

  // ---------------------------------------------------------------------------
  // Turn bookkeeping (context_compression Q2 — anti-thrashing cooldown)
  // ---------------------------------------------------------------------------

  async recordTurnStart(
    sessionId: string,
  ): Promise<{ turnNumber: number; lastCompactionTurn: number }> {
    const row = await this.run(
      () =>
        this.db
          .prepare(
            `UPDATE sessions SET turn_count = turn_count + 1
         WHERE id = ?
         RETURNING turn_count AS turnNumber, last_compaction_turn AS lastCompactionTurn`,
          )
          .get(sessionId) as { turnNumber: number; lastCompactionTurn: number } | undefined,
    );
    return row ?? { turnNumber: 0, lastCompactionTurn: 0 };
  }

  async recordCompactionTurn(sessionId: string, turnNumber: number): Promise<void> {
    await this.run(() =>
      this.db
        .prepare('UPDATE sessions SET last_compaction_turn = ? WHERE id = ?')
        .run(turnNumber, sessionId),
    );
  }

  // ---------------------------------------------------------------------------
  // Undo — soft-delete the most recent whole turns
  // ---------------------------------------------------------------------------

  /**
   * Soft-delete the last `n` TURNS and return how many were removed (fewer
   * when the session has fewer). A turn starts at a `role: 'user'` row and
   * holds every later row — assistant, `tool_result`, `user_steer` — up to the
   * next `user` row, so the cut is simply "from the n-th most recent live
   * `user` row to the end" (UBP-023). Pairing rows by adjacency instead
   * refused a tool-using turn and, asked for two, deleted a question and its
   * tool_use while its tool_result and answer stayed live. Pinned by
   * `__tests__/undo-turns.test.ts`.
   */
  async undoTurns(sessionId: string, n: number): Promise<number> {
    return this.run(() => this.undoTurnsSync(sessionId, n));
  }

  private undoTurnsSync(sessionId: string, n: number): number {
    if (n < 1) return 0;
    const users = this.db
      .prepare(
        `SELECT timestamp, rowid AS _row FROM messages
         WHERE session_id = ? AND deleted_at IS NULL AND role = 'user'
         ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
      )
      .all(sessionId, n) as Array<{ timestamp: string; _row: number }>;
    const cut = users[users.length - 1];
    if (!cut) return 0;
    const turns = users.length;
    const rows = this.db
      .prepare(
        `SELECT id FROM messages
         WHERE session_id = ? AND deleted_at IS NULL
           AND (timestamp > ? OR (timestamp = ? AND rowid >= ?))`,
      )
      .all(sessionId, cut.timestamp, cut.timestamp, cut._row) as Array<{ id: string }>;
    const toDelete = rows.map((r) => r.id);
    if (toDelete.length === 0) return 0;
    const now = new Date().toISOString();
    const placeholders = toDelete.map(() => '?').join(',');
    // The session's token/cost columns are a derived cache of the surviving
    // `messages` rows (analytics decision 9), so the soft-delete and the
    // rollup subtraction have to land together or the cache goes stale.
    this.db
      .transaction(() => {
        this.subtractMessageUsage(sessionId, toDelete);
        this.db
          .prepare(`UPDATE messages SET deleted_at = ? WHERE id IN (${placeholders})`)
          .run(now, ...toDelete);
      })
      .immediate();
    return turns;
  }

  /**
   * Take the usage recorded on the given (still-live) messages back out of the
   * session's rollup columns. Only rows belonging to `sessionId` that have not
   * already been soft-deleted count, so a row can never be subtracted twice.
   *
   * Clamped at zero: sessions written before rollups were maintained carry
   * message usage the columns never saw, and a negative total is a worse lie
   * than a floored one.
   */
  private subtractMessageUsage(sessionId: string, messageIds: string[]): void {
    const placeholders = messageIds.map(() => '?').join(',');
    const removed = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens), 0)          AS input_tokens,
                COALESCE(SUM(output_tokens), 0)         AS output_tokens,
                COALESCE(SUM(cache_read_tokens), 0)     AS cache_read_tokens,
                COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
                COALESCE(SUM(estimated_cost_usd), 0)    AS estimated_cost_usd
         FROM messages
         WHERE session_id = ? AND deleted_at IS NULL AND id IN (${placeholders})`,
      )
      .get(sessionId, ...messageIds) as {
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_creation_tokens: number;
      estimated_cost_usd: number;
    };

    this.db
      .prepare(
        `UPDATE sessions SET
           input_tokens          = max(input_tokens - ?, 0),
           output_tokens         = max(output_tokens - ?, 0),
           cache_read_tokens     = max(cache_read_tokens - ?, 0),
           cache_creation_tokens = max(cache_creation_tokens - ?, 0),
           estimated_cost_usd    = max(estimated_cost_usd - ?, 0.0)
         WHERE id = ?`,
      )
      .run(
        removed.input_tokens,
        removed.output_tokens,
        removed.cache_read_tokens,
        removed.cache_creation_tokens,
        removed.estimated_cost_usd,
        sessionId,
      );
  }

  // ---------------------------------------------------------------------------
  // Maintenance
  // ---------------------------------------------------------------------------

  /**
   * A5 backfill — re-derive `messages.estimated_cost_usd` from the token counts
   * already stored on each row, using the one shared rate table.
   *
   * History written before `@ethosagent/pricing` existed is poisoned in two
   * directions: three providers hardcoded every call to $0, and llm-anthropic
   * priced any unrecognised `claude-*` id at Sonnet rates. Both are recorded
   * numbers, so no amount of fixing the emitters repairs what is already on
   * disk. This does.
   *
   * The model comes from `sessions.model` — `messages` has no model column, and
   * the session's model is the only per-row signal that exists. A session whose
   * model was switched mid-conversation is re-priced entirely at its current
   * model; that is a known approximation and still strictly better than a
   * column of zeros.
   *
   * IDEMPOTENT. The cost is a pure function of (model, token counts), and the
   * session rollup is rewritten to the sum it must equal rather than adjusted by
   * a delta, so a second run writes nothing and reports 0 rows updated.
   *
   * ROLLUP INVARIANT (analytics decision 9). `sessions.estimated_cost_usd` is a
   * derived cache of the live `messages` rows. Rewriting message costs without
   * rebuilding it would leave the cache stale — the exact invariant A1's
   * consistency test pins — so both land in one transaction.
   *
   * `tool_result` rows are skipped: their cost is a tool-reported `cost_usd`
   * (zero tokens, written by `processTools` in
   * packages/core/src/agent-loop/stages/tool-processing.ts), not a function of
   * tokens, so re-deriving it would erase real spend. They still count in the
   * rollup sum. Pinned by `__tests__/recompute-costs.test.ts`.
   */
  async recomputeMessageCosts(): Promise<RecomputeCostsResult> {
    const rows = this.db
      .prepare(
        `SELECT m.id, m.input_tokens, m.output_tokens, m.cache_read_tokens,
                m.cache_creation_tokens, m.estimated_cost_usd, s.model
         FROM messages m
         JOIN sessions s ON s.id = m.session_id
         WHERE m.input_tokens IS NOT NULL AND m.role != 'tool_result'`,
      )
      .all() as Array<{
      id: string;
      input_tokens: number;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_creation_tokens: number | null;
      estimated_cost_usd: number | null;
      model: string;
    }>;

    const unpriced = new Set<string>();
    const updates: Array<{ id: string; cost: number }> = [];
    for (const r of rows) {
      const { costUsd, basis } = estimateCost(r.model, {
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens ?? 0,
        cacheReadTokens: r.cache_read_tokens ?? 0,
        cacheCreationTokens: r.cache_creation_tokens ?? 0,
      });
      if (basis === 'unknown') unpriced.add(r.model);
      if (r.estimated_cost_usd !== costUsd) updates.push({ id: r.id, cost: costUsd });
    }

    // `IS NOT` is SQLite's null-safe comparison, so a session already holding
    // the right total is left alone and the reported count means "changed".
    const sessionsUpdated = this.db.transaction(() => {
      const setCost = this.db.prepare('UPDATE messages SET estimated_cost_usd = ? WHERE id = ?');
      for (const u of updates) setCost.run(u.cost, u.id);
      return this.db
        .prepare(
          `UPDATE sessions SET estimated_cost_usd = COALESCE(
             (SELECT SUM(estimated_cost_usd) FROM messages
              WHERE session_id = sessions.id AND deleted_at IS NULL), 0.0)
           WHERE estimated_cost_usd IS NOT COALESCE(
             (SELECT SUM(estimated_cost_usd) FROM messages
              WHERE session_id = sessions.id AND deleted_at IS NULL), 0.0)`,
        )
        .run().changes;
    })();

    return {
      messagesScanned: rows.length,
      messagesUpdated: updates.length,
      sessionsUpdated,
      unpricedModels: [...unpriced].sort(),
    };
  }

  // ---------------------------------------------------------------------------
  // FW-4 — title management
  // ---------------------------------------------------------------------------

  async setTitle(sessionId: string, title: string | null): Promise<void> {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, now, sessionId);
  }

  // ---------------------------------------------------------------------------
  // FW-2 — resume lookup
  // ---------------------------------------------------------------------------

  async findMostRecent(platform?: string): Promise<Session | null> {
    // rowid tie-breaks same-millisecond timestamps (higher rowid = later insert/update)
    const row = platform
      ? this.db
          .prepare(
            'SELECT *, rowid AS _row FROM sessions WHERE platform = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1',
          )
          .get(platform)
      : this.db
          .prepare(
            'SELECT *, rowid AS _row FROM sessions ORDER BY updated_at DESC, rowid DESC LIMIT 1',
          )
          .get();
    return row ? this.rowToSession(row as SessionRow) : null;
  }

  async findByTitle(query: string): Promise<Session[]> {
    const lower = query.toLowerCase();
    // 1. Exact match (case-insensitive)
    const exact = this.db
      .prepare('SELECT * FROM sessions WHERE LOWER(title) = ?')
      .all(lower) as SessionRow[];
    if (exact.length > 0) return exact.map(this.rowToSession);
    // 2. Fragment match (case-insensitive substring). `instr`, not LIKE, so a
    //    `%` or `_` in the query matches only itself.
    const fragment = this.db
      .prepare('SELECT * FROM sessions WHERE instr(LOWER(title), ?) > 0')
      .all(lower) as SessionRow[];
    return fragment.map(this.rowToSession);
  }

  async pruneOldSessions(olderThan: Date): Promise<number> {
    // `updated_at` alone is not "no recent traffic": `appendMessage` does not
    // bump it, so a session holding a message at or after the cutoff is kept.
    // Pinned by `__tests__/prune-live-session.test.ts`.
    const iso = olderThan.toISOString();
    const result = this.db
      .prepare(
        `DELETE FROM sessions WHERE updated_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM messages WHERE messages.session_id = sessions.id AND timestamp >= ?
           )`,
      )
      .run(iso, iso);
    // `retention.vacuumAfterPrune` — reclaim the freed pages. Only when the
    // prune actually deleted something: VACUUM rewrites the whole file behind a
    // write lock, so a no-op prune must not pay for it. `minVacuumIntervalDays`
    // throttles across restarts via the `store_meta` row.
    if (result.changes > 0 && this.vacuumAfterPrune) {
      await this.maybeVacuum();
    }
    return result.changes;
  }

  /**
   * Blank the conversation text of incognito sessions (plan incognito-sessions
   * D7/D8). One IMMEDIATE transaction; any failure (a damaged FTS index makes
   * the `messages_au` trigger throw) rolls it back and propagates. There is
   * deliberately no delete-on-error fallback. Pinned by
   * `__tests__/incognito-scrub.test.ts`.
   *
   * Targets: stamped sessions (`metadata.incognito = 1`) plus every session whose
   * key starts with `<stamped key>:`, stamped or not. With `sessionKey`, only that
   * stamped session and its descendants. Descendants match by exact `substr`
   * comparison, not `LIKE`, so `%`, `_` and ASCII case in a key cannot over-match.
   * With `olderThan`, only messages timestamped before it are blanked, and
   * session-level text (title, summaries, events, decisions) is cleared only for
   * sessions holding such a message, so an hourly sweep does not wipe a live chat.
   *
   * Blanked: `messages.content` (''), `tool_calls`, `content_blocks`;
   * `sessions.title`; `compressions.summary_text`; all `session_context_events`
   * and `session_decisions` rows. Kept: role, timestamp, ids, tool_name,
   * tool_call_id and every usage column. `messages_au` re-indexes FTS.
   */
  async scrubIncognito(opts: {
    sessionKey?: string;
    olderThan?: Date;
  }): Promise<{ messages: number; sessionIds: string[] }> {
    const iso = opts.olderThan?.toISOString();
    // `json_valid` guards `json_extract`, which throws on malformed metadata.
    // Same key as core's INCOGNITO_METADATA_KEY (extensions may not import it here).
    const stamped = (a: string) =>
      `CASE WHEN json_valid(${a}.metadata) THEN json_extract(${a}.metadata, '$.incognito') END = 1`;
    const run = this.db.transaction(() => {
      const params: unknown[] = [];
      let targetSql: string;
      if (opts.sessionKey !== undefined) {
        const prefix = `${opts.sessionKey}:`;
        targetSql = `SELECT s.id FROM sessions s
          WHERE EXISTS (SELECT 1 FROM sessions r WHERE r.key = ? AND ${stamped('r')})
            AND (s.key = ? OR substr(s.key, 1, length(?)) = ?)`;
        // `length()` counts characters like `substr`, unlike JS `.length` (UTF-16 units).
        params.push(opts.sessionKey, opts.sessionKey, prefix, prefix);
      } else {
        targetSql = `SELECT s.id FROM sessions s
          WHERE (${stamped('s')}
             OR EXISTS (SELECT 1 FROM sessions r WHERE ${stamped('r')}
                          AND substr(s.key, 1, length(r.key) + 1) = r.key || ':'))`;
      }
      if (iso !== undefined) {
        targetSql +=
          ' AND EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.timestamp < ?)';
        params.push(iso);
      }
      const ids = (this.db.prepare(targetSql).all(...params) as Array<{ id: string }>).map(
        (r) => r.id,
      );
      const touched = new Set<string>();
      let messages = 0;
      const hasTable = (name: string): boolean =>
        this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(name) !== undefined;
      const hasContext = hasTable('session_context_events');
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const ph = chunk.map(() => '?').join(',');
        // Only rows still carrying text: keeps the count honest and a re-run quiet.
        const msgRows = this.db
          .prepare(
            `UPDATE messages SET content = '', tool_calls = NULL, content_blocks = NULL
             WHERE session_id IN (${ph})
               AND (content != '' OR tool_calls IS NOT NULL OR content_blocks IS NOT NULL)
               ${iso !== undefined ? 'AND timestamp < ?' : ''}
             RETURNING session_id`,
          )
          .all(...chunk, ...(iso !== undefined ? [iso] : [])) as Array<{ session_id: string }>;
        messages += msgRows.length;
        for (const r of msgRows) touched.add(r.session_id);
        const sessRows = this.db
          .prepare(
            `UPDATE sessions SET title = NULL WHERE id IN (${ph}) AND title IS NOT NULL RETURNING id`,
          )
          .all(...chunk) as Array<{ id: string }>;
        for (const r of sessRows) touched.add(r.id);
        const compRows = this.db
          .prepare(
            `UPDATE compressions SET summary_text = NULL
             WHERE session_id IN (${ph}) AND summary_text IS NOT NULL RETURNING session_id`,
          )
          .all(...chunk) as Array<{ session_id: string }>;
        for (const r of compRows) touched.add(r.session_id);
        const decRows = this.db
          .prepare(`DELETE FROM session_decisions WHERE session_id IN (${ph}) RETURNING session_id`)
          .all(...chunk) as Array<{ session_id: string }>;
        for (const r of decRows) touched.add(r.session_id);
        if (hasContext) {
          const ctxRows = this.db
            .prepare(
              `DELETE FROM session_context_events WHERE session_id IN (${ph}) RETURNING session_id`,
            )
            .all(...chunk) as Array<{ session_id: string }>;
          for (const r of ctxRows) touched.add(r.session_id);
        }
      }
      return { messages, sessionIds: [...touched] };
    });
    return this.run(() => run.immediate());
  }

  async vacuum(): Promise<void> {
    this.db.exec('VACUUM');
  }

  /**
   * Claim the maintenance window, then vacuum. Both a lost claim (a peer
   * process already vacuumed inside the interval) and a locked database are a
   * SKIPPED maintenance pass, not a failed prune: the rows are already
   * deleted and `pruneOldSessions` must still report that count.
   */
  private async maybeVacuum(): Promise<void> {
    try {
      if (!this.claimVacuumWindow()) return;
      await this.vacuum();
    } catch (err) {
      if (isSqliteBusy(err)) return;
      throw err;
    }
  }

  /**
   * Atomically claim the vacuum window — the conditional UPDATE's affected-row
   * count IS the decision, the same idiom the delivery ledger's redelivery
   * claim uses. `ethos run-all` launches gateway and serve as separate
   * processes over one `sessions.db`; a read-then-vacuum check let both read
   * the same stale stamp, both decide to vacuum, and then collide on VACUUM's
   * exclusive write lock.
   *
   * The stamp is written BEFORE the VACUUM runs, so a vacuum that fails or is
   * interrupted does not leave every following prune retrying the full
   * database rewrite. The missing-row case is an `INSERT OR IGNORE`, so the
   * first-ever vacuum on a database is claimed by exactly one peer too.
   */
  private claimVacuumWindow(): boolean {
    const now = this.now();
    const cutoff = now - this.minVacuumIntervalMs;
    const claim = this.db.transaction((): boolean => {
      const updated = this.db
        .prepare('UPDATE store_meta SET value = ? WHERE key = ? AND CAST(value AS INTEGER) <= ?')
        .run(String(now), LAST_VACUUM_KEY, cutoff);
      if (updated.changes > 0) return true;
      const inserted = this.db
        .prepare('INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, ?)')
        .run(LAST_VACUUM_KEY, String(now));
      return inserted.changes > 0;
    });
    return claim.immediate();
  }

  /**
   * AN-D1 — spend and token aggregates over a window, for `ethos usage`.
   *
   * Reads the `messages` rows rather than the per-session rollup: the rollup is
   * a derived cache keyed to whole sessions, so a session straddling the window
   * boundary would contribute all of its spend to whichever side it started on.
   * Messages carry their own timestamp, so the window is exact.
   *
   * `dimension` picks the grouping key. `session`/`personality`/`channel`/
   * `model` join to `sessions`; `day` groups by UTC date. Half-open window
   * [since, until).
   */
  async usageAggregate(opts: {
    since: Date;
    until: Date;
    dimension: 'day' | 'model' | 'personality' | 'channel' | 'session' | 'source';
    /** Only sessions whose key starts with this, literally and case-sensitively:
     *  an exact `substr` comparison, not `LIKE`, which folds ASCII case and would
     *  mix the spend of bots whose ids differ only by case. Pinned by
     *  'keyPrefix is case-sensitive' in `__tests__/usage-aggregate.test.ts`.
     *  How one channel bot's spend is read: its sessions are keyed under
     *  `buildLaneKey(platform, botKey)` + `:` (plan openclaw-2026.9.6-gaps D5). */
    keyPrefix?: string;
  }): Promise<UsageAggregateRow[]> {
    const sourceCase = `CASE ${BACKGROUND_TURN_PREFIXES.map(
      (p) => `WHEN substr(s.key, 1, ${p.length + 1}) = '${p}:' THEN 'turn:${p}'`,
    ).join(' ')} ELSE 'turn' END`;
    const msgKey = {
      // `substr(timestamp, 1, 10)` over an ISO-8601 string is the UTC date, and
      // it stays sargable against idx_messages_session's timestamp component.
      day: 'substr(m.timestamp, 1, 10)',
      model: 's.model',
      personality: "COALESCE(s.personality_id, 'unknown')",
      channel: 's.platform',
      session: 'm.session_id',
      source: sourceCase,
    }[opts.dimension];
    const ledgerKey = {
      day: 'substr(l.ts, 1, 10)',
      model: 'l.model',
      personality: "COALESCE(l.personality_id, 'unknown')",
      channel: "COALESCE(l.platform, 'unknown')",
      session: "COALESCE(l.session_id, 'background')",
      source: "l.source_class || ':' || l.source_kind",
    }[opts.dimension];

    const prefix = opts.keyPrefix;
    const since = opts.since.toISOString();
    const until = opts.until.toISOString();
    const prefixArgs = prefix !== undefined ? [prefix, prefix] : [];
    // The repeated SUM(COALESCE…) columns, for table alias `t`.
    const sums = (t: string) => `COALESCE(SUM(${t}.input_tokens), 0)          AS inputTokens,
              COALESCE(SUM(${t}.output_tokens), 0)         AS outputTokens,
              COALESCE(SUM(${t}.cache_read_tokens), 0)     AS cacheReadTokens,
              COALESCE(SUM(${t}.cache_creation_tokens), 0) AS cacheCreationTokens,
              COALESCE(SUM(${t}.estimated_cost_usd), 0)    AS estimatedCostUsd`;

    // Both halves are normalised to the same columns and grouped once outside, so
    // a key present in both (a day, a model) merges into one row. Each half groups
    // by the EXPRESSION, never the `key` alias: `sessions.key` is a real column, so
    // `GROUP BY key` silently resolves to it and every dimension collapses to
    // per-session grouping.
    const halves: Array<{ sql: string; params: unknown[] }> = [
      {
        sql: `SELECT ${msgKey} AS key,
              ${sums('m')},
              COUNT(*)                                  AS messages,
              0                                         AS calls
         FROM messages m
         JOIN sessions s ON s.id = m.session_id
        WHERE m.timestamp >= ? AND m.timestamp < ?
          AND m.input_tokens IS NOT NULL
          ${prefix !== undefined ? 'AND substr(s.key, 1, length(?)) = ?' : ''}
        GROUP BY ${msgKey}`,
        params: [since, until, ...prefixArgs],
      },
      {
        sql: `SELECT ${ledgerKey} AS key,
              ${sums('l')},
              0                                         AS messages,
              COUNT(*)                                  AS calls
         FROM usage_ledger l
        WHERE l.ts >= ? AND l.ts < ?
          ${prefix !== undefined ? 'AND substr(l.session_key, 1, length(?)) = ?' : ''}
        GROUP BY ${ledgerKey}`,
        params: [since, until, ...prefixArgs],
      },
    ];
    const params = halves.flatMap((h) => h.params);

    return this.db
      .prepare(
        `SELECT key,
                SUM(inputTokens)         AS inputTokens,
                SUM(outputTokens)        AS outputTokens,
                SUM(cacheReadTokens)     AS cacheReadTokens,
                SUM(cacheCreationTokens) AS cacheCreationTokens,
                SUM(estimatedCostUsd)    AS estimatedCostUsd,
                SUM(messages)            AS messages,
                SUM(calls)               AS calls
           FROM (${halves.map((h) => h.sql).join(' UNION ALL ')})
          GROUP BY key
          ORDER BY estimatedCostUsd DESC`,
      )
      .all(...params) as UsageAggregateRow[];
  }

  /** Close the database connection (useful in tests). */
  close(): void {
    this.db.close();
  }
}

// ---------------------------------------------------------------------------
// Row type helpers
// ---------------------------------------------------------------------------

interface SessionRow {
  id: string;
  key: string;
  platform: string;
  model: string;
  provider: string;
  personality_id: string | null;
  parent_session_id: string | null;
  working_dir: string | null;
  title: string | null;
  pinned: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  estimated_cost_usd: number;
  api_call_count: number;
  compaction_count: number;
  metadata: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  session_id: string;
  role: string;
  content: string;
  tool_call_id: string | null;
  tool_name: string | null;
  tool_calls: string | null;
  content_blocks: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  estimated_cost_usd: number | null;
  request_system_tokens: number | null;
  request_tools_tokens: number | null;
  request_messages_tokens: number | null;
  trace_id: string | null;
  is_error: number | null;
  timestamp: string;
}

interface FtsRow {
  id: string;
  session_id: string;
  content: string;
  timestamp: string;
  score: number;
}

interface CompressionRow {
  id: string;
  session_id: string;
  created_at: string;
  engine_name: string;
  original_count: number;
  kept_count: number;
  summary_text: string | null;
  kept_from_message_id: string | null;
  summary_tokens: number;
  pre_total_tokens: number;
  post_total_tokens: number;
  duration_ms: number;
}

/** `JSON.parse` that degrades a SyntaxError to `undefined` and reports it. Any other error propagates. */
function parseJsonColumn<T>(
  raw: string | null,
  table: RowIssue['table'],
  id: string,
  column: RowIssue['column'],
  report: RowIssueSink | undefined,
): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    report?.({ table, id, column, reason: 'invalid_json' });
    return undefined;
  }
}

/** An unparseable timestamp becomes epoch (an honest "unknown") and is reported. */
function parseDateColumn(
  raw: string,
  table: RowIssue['table'],
  id: string,
  column: RowIssue['column'],
  report: RowIssueSink | undefined,
): Date {
  const date = new Date(raw);
  if (!Number.isNaN(date.getTime())) return date;
  report?.({ table, id, column, reason: 'invalid_timestamp' });
  return new Date(0);
}

function rowToSession(r: SessionRow, report: RowIssueSink | undefined): Session {
  return {
    id: r.id,
    key: r.key,
    platform: r.platform,
    model: r.model,
    provider: r.provider,
    personalityId: r.personality_id ?? undefined,
    parentSessionId: r.parent_session_id ?? undefined,
    workingDir: r.working_dir ?? undefined,
    title: r.title ?? undefined,
    pinned: !!r.pinned,
    usage: {
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheCreationTokens: r.cache_creation_tokens,
      estimatedCostUsd: r.estimated_cost_usd,
      apiCallCount: r.api_call_count,
      compactionCount: r.compaction_count,
    },
    metadata: parseJsonColumn<Record<string, unknown>>(
      r.metadata,
      'sessions',
      r.id,
      'metadata',
      report,
    ),
    createdAt: parseDateColumn(r.created_at, 'sessions', r.id, 'created_at', report),
    updatedAt: parseDateColumn(r.updated_at, 'sessions', r.id, 'updated_at', report),
  };
}

function rowToMessage(r: MessageRow, report: RowIssueSink | undefined): StoredMessage {
  return {
    id: r.id,
    sessionId: r.session_id,
    role: r.role as StoredMessage['role'],
    content: r.content,
    toolCallId: r.tool_call_id ?? undefined,
    toolName: r.tool_name ?? undefined,
    toolCalls: parseJsonColumn<NonNullable<StoredMessage['toolCalls']>>(
      r.tool_calls,
      'messages',
      r.id,
      'tool_calls',
      report,
    ),
    contentBlocks: parseJsonColumn<NonNullable<StoredMessage['contentBlocks']>>(
      r.content_blocks,
      'messages',
      r.id,
      'content_blocks',
      report,
    ),
    usage:
      r.input_tokens != null
        ? {
            inputTokens: r.input_tokens,
            outputTokens: r.output_tokens ?? 0,
            cacheReadTokens: r.cache_read_tokens ?? 0,
            cacheCreationTokens: r.cache_creation_tokens ?? 0,
            estimatedCostUsd: r.estimated_cost_usd ?? 0,
            ...(r.request_system_tokens != null &&
            r.request_tools_tokens != null &&
            r.request_messages_tokens != null
              ? {
                  requestTokens: {
                    system: r.request_system_tokens,
                    tools: r.request_tools_tokens,
                    messages: r.request_messages_tokens,
                  },
                }
              : {}),
          }
        : undefined,
    traceId: r.trace_id ?? undefined,
    // NULL is "never recorded", not "succeeded" — see StoredMessage.isError.
    isError: r.is_error === null ? undefined : r.is_error !== 0,
    timestamp: parseDateColumn(r.timestamp, 'messages', r.id, 'timestamp', report),
  };
}

function rowToCompression(r: CompressionRow): CompressionEvent {
  return {
    id: r.id,
    sessionId: r.session_id,
    createdAt: new Date(r.created_at),
    engineName: r.engine_name,
    originalCount: r.original_count,
    keptCount: r.kept_count,
    summaryText: r.summary_text ?? undefined,
    keptFromMessageId: r.kept_from_message_id ?? undefined,
    summaryTokens: r.summary_tokens,
    preTotalTokens: r.pre_total_tokens,
    postTotalTokens: r.post_total_tokens,
    durationMs: r.duration_ms,
  };
}

// ---------------------------------------------------------------------------
// FTS helpers
// ---------------------------------------------------------------------------

function escapeFtsQuery(query: string): string {
  // Wrap in quotes to treat as a phrase; escape internal quotes
  return `"${query.replace(/"/g, '""')}"`;
}

function extractSnippet(content: string, query: string): string {
  const lower = content.toLowerCase();
  const idx = lower.indexOf(query.toLowerCase());
  if (idx < 0) return content.slice(0, 200);
  const start = Math.max(0, idx - 50);
  const end = Math.min(content.length, idx + 150);
  return content.slice(start, end);
}
