import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SQLiteEvolutionArchive } from '../store';
import type { HeldoutQueryRow, VariantRow } from '../types';

const CTX = 'ctx-1';
const open: SQLiteEvolutionArchive[] = [];
function archive(path = ':memory:'): SQLiteEvolutionArchive {
  const a = new SQLiteEvolutionArchive(path);
  open.push(a);
  return a;
}
afterEach(() => {
  for (const a of open.splice(0)) {
    try {
      a.close();
    } catch (err) {
      void err;
    }
  }
});

function variant(id: string, over: Partial<VariantRow> = {}): VariantRow {
  return {
    id,
    personalityId: 'sage',
    parentId: null,
    epoch: 0,
    origin: 'live',
    manifest: { 'SOUL.md': `h-${id}`, 'toolset.yaml': null, 'config.yaml': 'c' },
    op: null,
    status: 'root',
    statusReason: null,
    toolBucket: 0,
    promptBucket: 0,
    staticPromptBytes: 10,
    runId: null,
    generation: null,
    promotionState: 'none',
    candidateId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}
const child = (id: string, parentId: string) =>
  variant(id, { parentId, origin: 'mutation', status: 'admitted' });

describe('run suite paths (v3)', () => {
  const run = (
    id: string,
    startedAt: string,
    suite?: { tasksPath: string; expectedPath: string },
  ) => ({
    id,
    personalityId: 'sage',
    epochRootId: 'r',
    contextHash: CTX,
    seed: 1,
    configJson: '{}',
    startedAt,
    ...(suite ? { suite } : {}),
  });
  const query = (id: string, createdAt: string): HeldoutQueryRow => ({
    id,
    personalityId: 'sage',
    suiteVersion: 'v1',
    variantId: 'c',
    liveVariantId: 'r',
    evaluationId: 'e',
    wins: true,
    reasons: [],
    createdAt,
  });

  it('suitePathsFor returns the paths of the newest run at or before the newest held-out query', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.insertVariant(child('c', 'r'));
    a.startRun(run('run1', '2026-12-01T01:00:00.000Z', { tasksPath: '/t1', expectedPath: '/e1' }));
    a.startRun(run('run2', '2026-12-01T02:00:00.000Z', { tasksPath: '/t2', expectedPath: '/e2' }));
    a.startRun(run('run3', '2026-12-01T05:00:00.000Z', { tasksPath: '/t3', expectedPath: '/e3' }));
    expect(a.suitePathsFor('c')).toBeNull();
    a.recordHeldoutQuery(query('q1', '2026-12-01T03:00:00.000Z'));
    expect(a.suitePathsFor('c')).toEqual({ tasksPath: '/t2', expectedPath: '/e2' });
  });

  it('is null when the run stored no paths', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.insertVariant(child('c', 'r'));
    a.startRun(run('run1', '2026-12-01T01:00:00.000Z'));
    a.recordHeldoutQuery(query('q1', '2026-12-01T03:00:00.000Z'));
    expect(a.suitePathsFor('c')).toBeNull();
  });

  it('migrates a v2 file by adding the nullable columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-v2-'));
    try {
      const path = join(dir, 'archive.db');
      const first = new SQLiteEvolutionArchive(path);
      first.database.exec(
        'ALTER TABLE runs DROP COLUMN tasks_path; ALTER TABLE runs DROP COLUMN expected_path; PRAGMA user_version = 2;',
      );
      first.close();
      const a = archive(path);
      expect(a.database.pragma('user_version')).toEqual([{ user_version: 3 }]);
      a.insertVariant(variant('r'));
      a.startRun(run('run1', 't', { tasksPath: '/t', expectedPath: '/e' }));
      expect(
        a.database.prepare('SELECT tasks_path FROM runs WHERE id = ?').get('run1'),
      ).toMatchObject({ tasks_path: '/t' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
