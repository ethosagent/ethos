import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '@ethosagent/sqlite';
import { describe, expect, it } from 'vitest';
import { SANDBOX_LEDGER_VERSION, SQLiteSandboxLedger } from '../index';
import { SANDBOX_LEDGER_SCHEMA } from '../schema';

function tables(l: SQLiteSandboxLedger): Array<{ name: string; sql: string }> {
  return l.database
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string; sql: string }>;
}

describe('SQLiteSandboxLedger — schema and versioning', () => {
  it('stamps user_version = 2', () => {
    const l = new SQLiteSandboxLedger(':memory:');
    expect(SANDBOX_LEDGER_VERSION).toBe(2);
    expect(l.database.pragma('user_version')).toEqual([{ user_version: 2 }]);
    l.close();
  });

  it('every table is STRICT', () => {
    const l = new SQLiteSandboxLedger(':memory:');
    const t = tables(l);
    expect(t.map((x) => x.name)).toEqual([
      'meta',
      'provider_probes',
      'sandbox_events',
      'sandbox_intervals',
      'sandboxes',
      'seed_snapshots',
    ]);
    for (const { name, sql } of t) expect(sql, name).toMatch(/\)\s*STRICT\s*$/);
    l.close();
  });

  it('creates the state, interval and retention indexes', () => {
    const l = new SQLiteSandboxLedger(':memory:');
    const idx = (
      l.database
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
        .all() as Array<{
        sql: string;
      }>
    ).map((r) => r.sql.replace(/\s+/g, ' '));
    expect(idx.some((s) => /ON sandboxes ?\(state\)/.test(s))).toBe(true);
    expect(idx.some((s) => /ON sandbox_intervals ?\(workspace_key, started_at\)/.test(s))).toBe(
      true,
    );
    expect(idx.some((s) => /ON sandboxes ?\(retain_until\)/.test(s))).toBe(true);
    l.close();
  });

  it('refuses to open a database stamped by a newer build', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-ledger-'));
    const path = join(dir, 'sandboxes.db');
    try {
      const raw = new Database(path);
      raw.pragma('user_version = 3');
      raw.close();
      expect(() => new SQLiteSandboxLedger(path)).toThrow(/newer than code/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates a v1 file to v2 and keeps every existing row (plan 08 Task 3.2)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-ledger-'));
    const path = join(dir, 'sandboxes.db');
    try {
      // A v1 file exactly as Wave 0-2 builds wrote it: the v1 tables, no provider_probes.
      const raw = new Database(path);
      raw.exec(
        SANDBOX_LEDGER_SCHEMA.replace(
          /CREATE TABLE IF NOT EXISTS provider_probes[\s\S]*?STRICT;/,
          '',
        ),
      );
      raw.pragma('user_version = 1');
      raw
        .prepare(
          `INSERT INTO sandboxes (workspace_key, provider, state, template, cpu, memory_mb, created_at)
           VALUES ('goal:g1', 'e2b', 'hibernated', 'base', 2, 4096, 1)`,
        )
        .run();
      raw.prepare("INSERT INTO meta (key, value) VALUES ('deployment_id', 'dep-1')").run();
      expect(
        raw.prepare("SELECT name FROM sqlite_master WHERE name = 'provider_probes'").all(),
      ).toEqual([]);
      raw.close();

      const l = new SQLiteSandboxLedger(path);
      expect(l.database.pragma('user_version')).toEqual([{ user_version: 2 }]);
      expect(l.getByKey('goal:g1')).toMatchObject({ provider: 'e2b', state: 'hibernated' });
      expect(l.deploymentId()).toBe('dep-1');
      l.recordProviderProbe({
        provider: 'acme/cloud',
        version: '1.0.0',
        ranAt: 5,
        status: 'passed',
        findings: [],
      });
      expect(l.providerProbe('acme/cloud', '1.0.0')?.status).toBe('passed');
      expect(tables(l).find((t) => t.name === 'provider_probes')?.sql).toMatch(/\)\s*STRICT\s*$/);
      l.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
