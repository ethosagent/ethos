// desktop_steps side table — plan/phases/08-desktop-computer-use.md D17, Task 5.1.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '@ethosagent/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DesktopStepRow, SqliteDesktopSteps } from '../desktop-steps';
import { SQLiteSessionStore } from '../index';

function step(over: Partial<DesktopStepRow> = {}): DesktopStepRow {
  return {
    sessionId: 's_1',
    runSeq: 1,
    step: 1,
    ts: 1_000,
    actor: 'agent',
    tool: 'desktop_click',
    argsJson: '{"x":1,"y":2}',
    effect: 'edit',
    approval: 'none',
    framePath: 'desktop/recordings/abc/1/1.png',
    ocrSha: null,
    guarded: false,
    note: null,
    ...over,
  };
}

describe('SqliteDesktopSteps', () => {
  let dir: string;
  let dbPath: string;
  let store: SqliteDesktopSteps;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ethos-desktop-steps-'));
    dbPath = join(dir, 'sessions.db');
    store = new SqliteDesktopSteps(dbPath);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates a STRICT table', () => {
    const db = new Database(dbPath);
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'desktop_steps'").get() as {
      sql: string;
    };
    db.close();
    expect(row.sql).toMatch(/\)\s*STRICT/);
  });

  it('round-trips every column', async () => {
    const row = step({ ocrSha: 'deadbeef', guarded: true, note: 'n', approval: 'granted' });
    await store.appendStep(row);
    expect(await store.listSteps('s_1')).toEqual([row]);
  });

  it('lists ordered by (run_seq, step), regardless of insert order', async () => {
    await store.appendStep(step({ runSeq: 2, step: 1 }));
    await store.appendStep(step({ runSeq: 1, step: 2 }));
    await store.appendStep(step({ runSeq: 1, step: 1 }));
    const got = await store.listSteps('s_1');
    expect(got.map((r) => [r.runSeq, r.step])).toEqual([
      [1, 1],
      [1, 2],
      [2, 1],
    ]);
  });

  it('filters by runSeq and session', async () => {
    await store.appendStep(step({ runSeq: 1 }));
    await store.appendStep(step({ runSeq: 2 }));
    await store.appendStep(step({ sessionId: 'other' }));
    const got = await store.listSteps('s_1', 2);
    expect(got.map((r) => r.runSeq)).toEqual([2]);
  });

  it('lists runs for a session ascending', async () => {
    await store.appendStep(step({ runSeq: 3 }));
    await store.appendStep(step({ runSeq: 1 }));
    await store.appendStep(step({ runSeq: 1, step: 2 }));
    expect(await store.listRuns('s_1')).toEqual([1, 3]);
  });

  it('latestFramedStep is the newest row with a frame, skipping later frameless rows', async () => {
    expect(await store.latestFramedStep('s_1')).toBeNull();
    await store.appendStep(step({ runSeq: 1, step: 1 }));
    await store.appendStep(step({ runSeq: 2, step: 1, framePath: null }));
    await store.appendStep(step({ runSeq: 1, step: 2 }));
    await store.appendStep(step({ runSeq: 2, step: 2, actor: 'system', framePath: null }));
    await store.appendStep(step({ sessionId: 's_2', runSeq: 9, step: 9 }));
    const got = await store.latestFramedStep('s_1');
    expect([got?.runSeq, got?.step]).toEqual([1, 2]);
    await store.appendStep(
      step({ runSeq: 2, step: 3, framePath: 'desktop/recordings/abc/2/3.png' }),
    );
    expect((await store.latestFramedStep('s_1'))?.step).toBe(3);
  });

  it('latestFramedStep is served by the partial idx_desktop_steps_framed index', async () => {
    const db = new Database(dbPath);
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT *, rowid AS _row FROM desktop_steps
         WHERE session_id = ? AND frame_path IS NOT NULL
         ORDER BY run_seq DESC, step DESC, _row DESC LIMIT 1`,
      )
      .all('s_1') as Array<{ detail: string }>;
    db.close();
    expect(plan.map((p) => p.detail).join('\n')).toContain('idx_desktop_steps_framed');
  });

  it('maxRunSeq is the highest recorded run of that session, 0 when none', async () => {
    expect(await store.maxRunSeq('s_1')).toBe(0);
    await store.appendStep(step({ runSeq: 3 }));
    await store.appendStep(step({ runSeq: 1 }));
    await store.appendStep(step({ sessionId: 'other', runSeq: 9 }));
    expect(await store.maxRunSeq('s_1')).toBe(3);
  });

  it('refuses a duplicate (session_id, run_seq, step)', async () => {
    await store.appendStep(step());
    await expect(store.appendStep(step({ tool: 'desktop_type' }))).rejects.toThrow();
    expect(await store.listSteps('s_1')).toHaveLength(1);
  });

  it('prune removes rows older than the cutoff and returns their frame paths', async () => {
    await store.appendStep(step({ step: 1, ts: 100, framePath: 'a.png' }));
    await store.appendStep(step({ step: 2, ts: 200, framePath: null }));
    await store.appendStep(step({ step: 3, ts: 300, framePath: 'c.png' }));
    const removed = await store.prune(250);
    expect(removed.sort()).toEqual(['a.png']);
    expect((await store.listSteps('s_1')).map((r) => r.step)).toEqual([3]);
  });

  it('prune runs its SELECT and DELETE inside one transaction', async () => {
    await store.appendStep(step({ step: 1, ts: 100, framePath: 'a.png' }));
    const db = (store as unknown as { db: Database.Database }).db;
    const spy = vi.spyOn(db, 'transaction');
    await store.prune(250);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('creation is idempotent on an existing sessions.db', async () => {
    const sessions = new SQLiteSessionStore(dbPath);
    await store.appendStep(step());
    const again = new SqliteDesktopSteps(dbPath);
    expect(await again.listSteps('s_1')).toHaveLength(1);
    again.close();
    sessions.close?.();
  });

  it('listSessions summarises every session, newest activity first', async () => {
    await store.appendStep(step({ sessionId: 'a', runSeq: 1, step: 1, ts: 1_000 }));
    await store.appendStep(step({ sessionId: 'a', runSeq: 2, step: 1, ts: 3_000 }));
    await store.appendStep(step({ sessionId: 'a', runSeq: 2, step: 2, ts: 3_500 }));
    await store.appendStep(step({ sessionId: 'b', runSeq: 1, step: 1, ts: 5_000 }));
    expect(await store.listSessions()).toEqual([
      { sessionId: 'b', runs: 1, steps: 1, firstTs: 5_000, lastTs: 5_000 },
      { sessionId: 'a', runs: 2, steps: 3, firstTs: 1_000, lastTs: 3_500 },
    ]);
  });

  it('listSessions is empty on a fresh table', async () => {
    expect(await store.listSessions()).toEqual([]);
  });
});
