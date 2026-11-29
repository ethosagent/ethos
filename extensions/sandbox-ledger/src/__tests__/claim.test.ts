// Lease fencing (plan 07 D5): `claim` is ONE conditional UPDATE … RETURNING,
// so two holders racing cannot both win. Pinned here.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SQLiteSandboxLedger } from '../index';

const row = {
  workspaceKey: 'goal:a',
  provider: 'fake',
  template: 't',
  cpu: 2,
  memoryMb: 1024,
  createdAt: 1,
};

describe('SQLiteSandboxLedger.claim — lease fencing', () => {
  it('is a single conditional UPDATE … RETURNING in the source', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'index.ts'), 'utf-8');
    const body = /claim\([^)]*\): boolean \{([\s\S]*?)\n {2}\}/.exec(src)?.[1] ?? '';
    expect(body).toMatch(/UPDATE sandboxes SET holder = \?/);
    expect(body).toMatch(/RETURNING/);
    expect(body.match(/prepare\(|\.stmt\./g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it('a superseded holder loses every CAS after the new holder claims', () => {
    const l = new SQLiteSandboxLedger(':memory:');
    l.insertCreating(row);
    expect(l.claim('goal:a', 'run:A', 30_000, 1_000)).toBe(true);
    expect(l.transition('goal:a', 'run:A', ['creating'], 'running')).toBe(true);
    // A goes stale; B takes over.
    expect(l.claim('goal:a', 'run:B', 30_000, 40_000)).toBe(true);
    expect(l.transition('goal:a', 'run:A', ['running'], 'hibernating')).toBe(false);
    expect(l.heartbeat('goal:a', 'run:A', 40_001)).toBe(false);
    expect(l.getByKey('goal:a')).toMatchObject({ state: 'running', holder: 'run:B' });
    l.close();
  });

  it('two connections on one file: only one claim wins', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-ledger-'));
    const path = join(dir, 'sandboxes.db');
    const a = new SQLiteSandboxLedger(path);
    const b = new SQLiteSandboxLedger(path);
    try {
      a.insertCreating(row);
      const wins = [a.claim('goal:a', 'run:A', 30_000, 5), b.claim('goal:a', 'run:B', 30_000, 5)];
      expect(wins.filter(Boolean)).toHaveLength(1);
    } finally {
      a.close();
      b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
