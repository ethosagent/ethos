import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '@ethosagent/sqlite';
import { describe, expect, it } from 'vitest';
import { SANDBOX_LEDGER_VERSION, SQLiteSandboxLedger } from '../index';

function tables(l: SQLiteSandboxLedger): Array<{ name: string; sql: string }> {
  return l.database
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string; sql: string }>;
}

describe('SQLiteSandboxLedger — schema and versioning', () => {
  it('stamps user_version = 1', () => {
    const l = new SQLiteSandboxLedger(':memory:');
    expect(SANDBOX_LEDGER_VERSION).toBe(1);
    expect(l.database.pragma('user_version')).toEqual([{ user_version: 1 }]);
    l.close();
  });

  it('every table is STRICT', () => {
    const l = new SQLiteSandboxLedger(':memory:');
    const t = tables(l);
    expect(t.map((x) => x.name)).toEqual([
      'meta',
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
      raw.pragma('user_version = 2');
      raw.close();
      expect(() => new SQLiteSandboxLedger(path)).toThrow(/newer than code/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
