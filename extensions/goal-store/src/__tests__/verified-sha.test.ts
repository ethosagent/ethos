import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '@ethosagent/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SQLiteGoalStore } from '../index';

const SHA = 'a'.repeat(40);

describe('SQLiteGoalStore: verified_sha', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const make = (store: SQLiteGoalStore) =>
    store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });

  it('updateStatus writes verifiedSha next to verificationLevel; a fresh goal has null', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = make(store);
    expect(store.get(goal.id)?.verifiedSha).toBeNull();
    store.updateStatus(goal.id, 'completed', { verificationLevel: 'verified', verifiedSha: SHA });
    expect(store.get(goal.id)).toMatchObject({ verificationLevel: 'verified', verifiedSha: SHA });
  });

  it('a status write without verifiedSha leaves it alone', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = make(store);
    store.updateStatus(goal.id, 'completed', { verificationLevel: 'verified', verifiedSha: SHA });
    store.updateStatus(goal.id, 'completed', { outputMd: 'x' });
    expect(store.get(goal.id)?.verifiedSha).toBe(SHA);
  });

  it('is additive and nullable: added to an older db, user_version stays 6', () => {
    dir = mkdtempSync(join(tmpdir(), 'goal-store-sha-'));
    const path = join(dir, 'goals.db');
    const first = new SQLiteGoalStore(path);
    first.close();
    const raw = new Database(path);
    raw.exec('ALTER TABLE goals DROP COLUMN verified_sha');
    raw.close();
    const store = new SQLiteGoalStore(path);
    store.close();
    const check = new Database(path);
    const cols = (check.pragma('table_info(goals)') as Array<{ name: string }>).map((c) => c.name);
    const version = (check.pragma('user_version') as Array<{ user_version: number }>)[0]
      ?.user_version;
    check.close();
    expect(cols).toContain('verified_sha');
    expect(version).toBe(6);
  });
});
