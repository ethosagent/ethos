import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SQLiteSandboxLedger } from '../index';

describe('SQLiteSandboxLedger — durability posture', () => {
  it('durability posture is FULL', () => {
    // NOT a candidate for `synchronous = NORMAL` (.claude/rules/sqlite-durability.md):
    // a row rolled back by a power cut is a workspace Ethos no longer knows it
    // owns — a goal loses its files, and the box bills until the orphan reaper
    // finds it. Asserted against the opened connection, not the source text.
    const l = new SQLiteSandboxLedger(':memory:');
    expect(l.database.pragma('synchronous')).toEqual([{ synchronous: 2 }]);
    l.close();
  });

  it('a row inserted creating survives a close without transition', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-ledger-'));
    const path = join(dir, 'sandboxes.db');
    try {
      const a = new SQLiteSandboxLedger(path);
      const deployment = a.deploymentId();
      a.insertCreating({
        workspaceKey: 'goal:crash',
        provider: 'fake',
        template: 't',
        cpu: 1,
        memoryMb: 512,
        createdAt: 7,
      });
      a.close();
      const b = new SQLiteSandboxLedger(path);
      expect(b.getByKey('goal:crash')?.state).toBe('creating');
      expect(b.deploymentId()).toBe(deployment);
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
