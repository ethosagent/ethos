// sandboxes.db schema (plan 08 Task 0.6; v2 adds `provider_probes`, Task 3.2). Every table is
// STRICT; pinned by `__tests__/migrations.test.ts`. The baseline is the latest shape (every
// statement `IF NOT EXISTS`); `SANDBOX_LEDGER_MIGRATIONS[v]` brings a v(v-1) file up to v.

export const SANDBOX_LEDGER_VERSION = 2;

/** One startup capability probe per (provider, package version): `ProviderProbeResult` as JSON. */
const PROVIDER_PROBES = `
CREATE TABLE IF NOT EXISTS provider_probes (
  provider  TEXT NOT NULL,
  version   TEXT NOT NULL,
  status    TEXT NOT NULL,
  ran_at    INTEGER NOT NULL,
  result    TEXT NOT NULL,
  PRIMARY KEY (provider, version)
) STRICT;
`;

export const SANDBOX_LEDGER_MIGRATIONS: Record<
  number,
  (db: { exec(sql: string): unknown }) => void
> = {
  2: (db) => {
    db.exec(PROVIDER_PROBES);
  },
};

export const SANDBOX_LEDGER_SCHEMA = `
CREATE TABLE IF NOT EXISTS sandboxes (
  workspace_key        TEXT PRIMARY KEY,
  provider             TEXT NOT NULL,
  provider_sandbox_id  TEXT,
  state                TEXT NOT NULL,
  snapshot_ref         TEXT,
  snapshot_mode        TEXT,
  snapshot_expires_at  INTEGER,
  holder               TEXT,
  holder_heartbeat_at  INTEGER,
  region               TEXT,
  template             TEXT NOT NULL,
  cpu                  REAL NOT NULL,
  memory_mb            INTEGER NOT NULL,
  created_at           INTEGER NOT NULL,
  last_exec_at         INTEGER,
  secret_epoch         INTEGER NOT NULL DEFAULT 0,
  retain_until         INTEGER,
  pinned               INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS sandboxes_state ON sandboxes (state);
CREATE INDEX IF NOT EXISTS sandboxes_retain_until ON sandboxes (retain_until);
CREATE INDEX IF NOT EXISTS sandboxes_provider_id ON sandboxes (provider, provider_sandbox_id);

CREATE TABLE IF NOT EXISTS sandbox_intervals (
  id             INTEGER PRIMARY KEY,
  workspace_key  TEXT NOT NULL,
  started_at     INTEGER NOT NULL,
  ended_at       INTEGER,
  cause          TEXT NOT NULL,
  vcpu           REAL NOT NULL,
  memory_mb      INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS sandbox_intervals_key ON sandbox_intervals (workspace_key, started_at);
CREATE UNIQUE INDEX IF NOT EXISTS sandbox_intervals_one_open
  ON sandbox_intervals (workspace_key) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS sandbox_events (
  id             INTEGER PRIMARY KEY,
  workspace_key  TEXT NOT NULL,
  kind           TEXT NOT NULL,
  duration_ms    INTEGER,
  ok             INTEGER NOT NULL,
  detail         TEXT,
  created_at     INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS sandbox_events_key ON sandbox_events (workspace_key, created_at);

CREATE TABLE IF NOT EXISTS seed_snapshots (
  provider      TEXT NOT NULL,
  url_hash      TEXT NOT NULL,
  commit_sha    TEXT NOT NULL,
  snapshot_ref  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER,
  PRIMARY KEY (provider, url_hash, commit_sha)
) STRICT;

CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
) STRICT;
${PROVIDER_PROBES}`;
