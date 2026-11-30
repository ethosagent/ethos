// @ethosagent/sandbox-ledger — `sandboxes.db`, the SQLite `SandboxLedgerPort`
// (plan 07 D5, plan 08 Task 0.6). One row per workspace key, fenced by its
// holder; the lifecycle manager in @ethosagent/execution-sandbox is its only
// writer (plan 08 S4).
//
// Durability: `synchronous = FULL` (a rolled-back row is a workspace Ethos no
// longer knows it owns). Pinned by `__tests__/durability.test.ts` and listed
// in .claude/rules/sqlite-durability.md.
//
// The caller passes a path whose parent directory exists (wiring creates it);
// this package opens it through @ethosagent/sqlite and imports no `node:fs`.

import { randomUUID } from 'node:crypto';
import {
  type NewSandboxRow,
  newRow,
  type ProviderProbeResult,
  type SandboxEvent,
  type SandboxInterval,
  SandboxIntervalOpenError,
  type SandboxLedgerPort,
  type SandboxProviderStats,
  type SandboxRow,
  type SandboxRowPatch,
  type SandboxState,
  type SeedSnapshotRow,
} from '@ethosagent/execution-sandbox';
import Database, { migrate } from '@ethosagent/sqlite';
import type { HibernateMode } from '@ethosagent/types';
import { SANDBOX_LEDGER_MIGRATIONS, SANDBOX_LEDGER_SCHEMA, SANDBOX_LEDGER_VERSION } from './schema';

export { SANDBOX_LEDGER_SCHEMA, SANDBOX_LEDGER_VERSION } from './schema';

type Db = InstanceType<typeof Database>;
type Stmt = ReturnType<Db['prepare']>;

interface DbRow {
  workspace_key: string;
  provider: string;
  provider_sandbox_id: string | null;
  state: string;
  snapshot_ref: string | null;
  snapshot_mode: string | null;
  snapshot_expires_at: number | null;
  holder: string | null;
  holder_heartbeat_at: number | null;
  region: string | null;
  template: string;
  cpu: number;
  memory_mb: number;
  created_at: number;
  last_exec_at: number | null;
  secret_epoch: number;
  retain_until: number | null;
  pinned: number;
}

const COLUMN: Record<keyof SandboxRowPatch, string> = {
  providerSandboxId: 'provider_sandbox_id',
  snapshotRef: 'snapshot_ref',
  snapshotMode: 'snapshot_mode',
  snapshotExpiresAt: 'snapshot_expires_at',
  holder: 'holder',
  holderHeartbeatAt: 'holder_heartbeat_at',
  region: 'region',
  template: 'template',
  cpu: 'cpu',
  memoryMb: 'memory_mb',
  lastExecAt: 'last_exec_at',
  secretEpoch: 'secret_epoch',
  retainUntil: 'retain_until',
  pinned: 'pinned',
};

function toRow(r: DbRow): SandboxRow {
  return {
    workspaceKey: r.workspace_key,
    provider: r.provider,
    providerSandboxId: r.provider_sandbox_id,
    state: r.state as SandboxState,
    snapshotRef: r.snapshot_ref,
    snapshotMode: r.snapshot_mode as HibernateMode | null,
    snapshotExpiresAt: r.snapshot_expires_at,
    holder: r.holder,
    holderHeartbeatAt: r.holder_heartbeat_at,
    region: r.region,
    template: r.template,
    cpu: r.cpu,
    memoryMb: r.memory_mb,
    createdAt: r.created_at,
    lastExecAt: r.last_exec_at,
    secretEpoch: r.secret_epoch,
    retainUntil: r.retain_until,
    pinned: r.pinned === 1,
  };
}

function toSeed(r: Record<string, unknown>): SeedSnapshotRow {
  return {
    provider: String(r.provider),
    urlHash: String(r.url_hash),
    commitSha: String(r.commit_sha),
    snapshotRef: String(r.snapshot_ref),
    createdAt: Number(r.created_at),
    expiresAt: r.expires_at === null ? null : Number(r.expires_at),
  };
}

function bind(value: unknown): string | number | null {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === undefined) return null;
  return value as string | number | null;
}

function patchSql(patch: SandboxRowPatch): {
  sets: string[];
  values: Array<string | number | null>;
} {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [k, v] of Object.entries(patch)) {
    const col = COLUMN[k as keyof SandboxRowPatch];
    if (!col) continue;
    sets.push(`${col} = ?`);
    values.push(bind(v));
  }
  return { sets, values };
}

/** ` AND provider = ?` and its parameter, when a read is scoped to one provider. */
function byProvider(provider: string | undefined): { sql: string; params: string[] } {
  return provider === undefined
    ? { sql: '', params: [] }
    : { sql: ' AND provider = ?', params: [provider] };
}

export class SQLiteSandboxLedger implements SandboxLedgerPort {
  private readonly db: Db;
  /** Prepared statements, keyed by SQL text (the dynamic `IN (…)` / patch shapes included). */
  private readonly stmts = new Map<string, Stmt>();
  private deployment: string | null = null;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    // FULL, explicitly: see the file header and the durability test.
    this.db.pragma('synchronous = FULL');
    this.db.pragma('busy_timeout = 5000');
    migrate(this.db, {
      name: 'sandbox-ledger',
      targetVersion: SANDBOX_LEDGER_VERSION,
      baseline: SANDBOX_LEDGER_SCHEMA,
      migrations: SANDBOX_LEDGER_MIGRATIONS,
    });
  }

  /** The open connection, for diagnostics and the store's own tests. */
  get database(): Db {
    return this.db;
  }

  close(): void {
    this.db.close();
  }

  private q(sql: string): Stmt {
    let st = this.stmts.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.stmts.set(sql, st);
    }
    return st;
  }

  /** Read once, then memoised: the row is written once and never changes. */
  deploymentId(): string {
    if (this.deployment !== null) return this.deployment;
    this.q("INSERT OR IGNORE INTO meta (key, value) VALUES ('deployment_id', ?)").run(randomUUID());
    const r = this.q("SELECT value FROM meta WHERE key = 'deployment_id'").get() as {
      value: string;
    };
    this.deployment = r.value;
    return r.value;
  }

  getByKey(key: string): SandboxRow | null {
    const r = this.q('SELECT * FROM sandboxes WHERE workspace_key = ?').get(key) as
      | DbRow
      | undefined;
    return r ? toRow(r) : null;
  }

  findByProviderId(provider: string, providerSandboxId: string): SandboxRow | null {
    const r = this.q(
      "SELECT * FROM sandboxes WHERE provider = ? AND provider_sandbox_id = ? AND state != 'destroyed' LIMIT 1",
    ).get(provider, providerSandboxId) as DbRow | undefined;
    return r ? toRow(r) : null;
  }

  insertCreating(input: NewSandboxRow): boolean {
    const r = newRow(input);
    const res = this.q(
      `INSERT OR IGNORE INTO sandboxes
           (workspace_key, provider, state, holder, holder_heartbeat_at, region, template, cpu, memory_mb, created_at, secret_epoch, pinned)
         VALUES (?, ?, 'creating', ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    ).run(
      r.workspaceKey,
      r.provider,
      r.holder,
      r.holderHeartbeatAt,
      r.region,
      r.template,
      r.cpu,
      r.memoryMb,
      r.createdAt,
    );
    return res.changes === 1;
  }

  claim(key: string, holder: string, staleMs: number, now: number): boolean {
    const won = this.q(
      `UPDATE sandboxes SET holder = ?, holder_heartbeat_at = ?
          WHERE workspace_key = ?
            AND (holder IS NULL OR holder = ? OR holder_heartbeat_at IS NULL OR holder_heartbeat_at <= ?)
          RETURNING workspace_key`,
    ).get(holder, now, key, holder, now - staleMs);
    return won !== undefined;
  }

  heartbeatMany(held: ReadonlyArray<readonly [string, string]>, now: number): string[] {
    if (held.length === 0) return [];
    return this.db.transaction(() =>
      held.filter(([key, holder]) => !this.heartbeat(key, holder, now)).map(([key]) => key),
    )();
  }

  heartbeat(key: string, holder: string, now: number): boolean {
    return (
      this.q(
        'UPDATE sandboxes SET holder_heartbeat_at = ? WHERE workspace_key = ? AND holder = ?',
      ).run(now, key, holder).changes === 1
    );
  }

  transition(
    key: string,
    holder: string | undefined,
    from: readonly SandboxState[],
    to: SandboxState,
    patch: SandboxRowPatch = {},
  ): boolean {
    if (from.length === 0) return false;
    const { sets, values } = patchSql(patch);
    const holderSql = holder === undefined ? '' : ' AND holder IS ?';
    const sql = `UPDATE sandboxes SET ${['state = ?', ...sets].join(', ')}
      WHERE workspace_key = ? AND state IN (${from.map(() => '?').join(', ')})${holderSql}`;
    const params: Array<string | number | null> = [to, ...values, key, ...from];
    if (holder !== undefined) params.push(holder);
    return this.q(sql).run(...params).changes === 1;
  }

  patch(key: string, patch: SandboxRowPatch): void {
    const { sets, values } = patchSql(patch);
    if (sets.length === 0) return;
    this.q(`UPDATE sandboxes SET ${sets.join(', ')} WHERE workspace_key = ?`).run(...values, key);
  }

  openInterval(
    key: string,
    startedAt: number,
    cause: string,
    vcpu: number,
    memoryMb: number,
  ): void {
    try {
      this.q(
        'INSERT INTO sandbox_intervals (workspace_key, started_at, ended_at, cause, vcpu, memory_mb) VALUES (?, ?, NULL, ?, ?, ?)',
      ).run(key, startedAt, cause, vcpu, memoryMb);
    } catch (err) {
      // The partial unique index `sandbox_intervals_one_open` is the enforcer.
      if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) {
        throw new SandboxIntervalOpenError(key);
      }
      throw err;
    }
  }

  closeInterval(key: string, endedAt: number): void {
    this.q(
      'UPDATE sandbox_intervals SET ended_at = ? WHERE workspace_key = ? AND ended_at IS NULL',
    ).run(endedAt, key);
  }

  intervals(key: string): SandboxInterval[] {
    const rows = this.q(
      'SELECT * FROM sandbox_intervals WHERE workspace_key = ? ORDER BY started_at, id',
    ).all(key) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      workspaceKey: String(r.workspace_key),
      startedAt: Number(r.started_at),
      endedAt: r.ended_at === null ? null : Number(r.ended_at),
      cause: String(r.cause),
      vcpu: Number(r.vcpu),
      memoryMb: Number(r.memory_mb),
    }));
  }

  openIntervalStart(key: string): number | null {
    const r = this.q(
      'SELECT started_at FROM sandbox_intervals WHERE workspace_key = ? AND ended_at IS NULL',
    ).get(key) as { started_at: number } | undefined;
    return r ? r.started_at : null;
  }

  listByState(states: readonly SandboxState[], provider?: string): SandboxRow[] {
    if (states.length === 0) return [];
    const p = byProvider(provider);
    const rows = this.q(
      `SELECT *, rowid AS _row FROM sandboxes WHERE state IN (${states.map(() => '?').join(', ')})${p.sql}
          ORDER BY created_at, _row`,
    ).all(...states, ...p.params) as DbRow[];
    return rows.map(toRow);
  }

  recordEvent(e: SandboxEvent): void {
    this.q(
      'INSERT INTO sandbox_events (workspace_key, kind, duration_ms, ok, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(e.workspaceKey, e.kind, e.durationMs, e.ok ? 1 : 0, e.detail, e.createdAt);
  }

  events(key: string): SandboxEvent[] {
    const rows = this.q(
      'SELECT * FROM sandbox_events WHERE workspace_key = ? ORDER BY created_at, id',
    ).all(key) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      workspaceKey: String(r.workspace_key),
      kind: String(r.kind),
      durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
      ok: r.ok === 1,
      detail: r.detail === null ? null : String(r.detail),
      createdAt: Number(r.created_at),
    }));
  }

  providerStats(provider: string): SandboxProviderStats {
    const w = this.q(
      "SELECT COUNT(*) AS n FROM sandboxes WHERE provider = ? AND state != 'destroyed'",
    ).get(provider) as { n: number };
    // One pass over the provider's events, grouped by what metrics count.
    const groups = this.q(
      `SELECT e.kind AS kind, e.ok AS ok, (e.detail IS NOT NULL AND e.detail = 'not_found') AS gone,
              COUNT(*) AS n
         FROM sandbox_events e JOIN sandboxes s ON s.workspace_key = e.workspace_key
        WHERE s.provider = ? AND e.kind IN ('hibernate', 'downgrade')
        GROUP BY e.kind, e.ok, gone`,
    ).all(provider) as Array<{ kind: string; ok: number; gone: number; n: number }>;
    const restores = this.q(
      `SELECT e.duration_ms AS d
         FROM sandbox_events e JOIN sandboxes s ON s.workspace_key = e.workspace_key
        WHERE s.provider = ? AND e.kind = 'restore' AND e.ok = 1 AND e.duration_ms IS NOT NULL`,
    ).all(provider) as Array<{ d: number }>;
    const seeds = this.q('SELECT COUNT(*) AS n FROM seed_snapshots WHERE provider = ?').get(
      provider,
    ) as { n: number };
    let pauseRefusals = 0;
    let downgrades = 0;
    for (const g of groups) {
      if (g.kind === 'hibernate' && g.ok === 0 && g.gone === 0) pauseRefusals += Number(g.n);
      else if (g.kind === 'downgrade') downgrades += Number(g.n);
    }
    return {
      workspaces: Number(w.n),
      restoreDurationsMs: restores.map((r) => Number(r.d)),
      pauseRefusals,
      downgrades,
      seedSnapshots: Number(seeds.n),
    };
  }

  seedSnapshot(
    provider: string,
    urlHash: string,
    commitSha: string,
    now: number,
  ): SeedSnapshotRow | null {
    const r = this.q(
      `SELECT * FROM seed_snapshots WHERE provider = ? AND url_hash = ? AND commit_sha = ?
           AND (expires_at IS NULL OR expires_at > ?)`,
    ).get(provider, urlHash, commitSha, now) as Record<string, unknown> | undefined;
    return r ? toSeed(r) : null;
  }

  recordSeedSnapshot(row: SeedSnapshotRow): void {
    this.q(
      `INSERT OR REPLACE INTO seed_snapshots (provider, url_hash, commit_sha, snapshot_ref, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(row.provider, row.urlHash, row.commitSha, row.snapshotRef, row.createdAt, row.expiresAt);
  }

  expiredSeedSnapshots(now: number, provider?: string): SeedSnapshotRow[] {
    const p = byProvider(provider);
    const rows = this.q(
      `SELECT *, rowid AS _row FROM seed_snapshots WHERE expires_at IS NOT NULL AND expires_at <= ?${p.sql} ORDER BY created_at, _row`,
    ).all(now, ...p.params) as Array<Record<string, unknown>>;
    return rows.map(toSeed);
  }

  listSeedSnapshots(provider?: string): SeedSnapshotRow[] {
    const p = byProvider(provider);
    const where = p.sql ? `WHERE 1 = 1${p.sql}` : '';
    const rows = this.q(
      `SELECT *, rowid AS _row FROM seed_snapshots ${where} ORDER BY created_at, _row`,
    ).all(...p.params) as Array<Record<string, unknown>>;
    return rows.map(toSeed);
  }

  deleteSeedSnapshot(provider: string, urlHash: string, commitSha: string): void {
    this.q('DELETE FROM seed_snapshots WHERE provider = ? AND url_hash = ? AND commit_sha = ?').run(
      provider,
      urlHash,
      commitSha,
    );
  }

  setRetainUntil(key: string, at: number | null): void {
    this.q('UPDATE sandboxes SET retain_until = ? WHERE workspace_key = ?').run(at, key);
  }

  dueForDestroy(now: number, provider?: string): SandboxRow[] {
    const p = byProvider(provider);
    const rows = this.q(
      `SELECT *, rowid AS _row FROM sandboxes
          WHERE state != 'destroyed' AND retain_until IS NOT NULL AND retain_until <= ?${p.sql}
          ORDER BY created_at, _row`,
    ).all(now, ...p.params) as DbRow[];
    return rows.map(toRow);
  }

  providerProbe(provider: string, version: string): ProviderProbeResult | null {
    const r = this.q('SELECT result FROM provider_probes WHERE provider = ? AND version = ?').get(
      provider,
      version,
    ) as { result: string } | undefined;
    return r ? (JSON.parse(r.result) as ProviderProbeResult) : null;
  }

  recordProviderProbe(result: ProviderProbeResult): void {
    this.q(
      `INSERT OR REPLACE INTO provider_probes (provider, version, status, ran_at, result)
         VALUES (?, ?, ?, ?, ?)`,
    ).run(result.provider, result.version, result.status, result.ranAt, JSON.stringify(result));
  }
}
