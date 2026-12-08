import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, rawDb, tmpDb } from './fixtures';

describe('SQLiteMissionStore: durability posture', () => {
  it('durability posture: synchronous is FULL', () => {
    // The action ledger and the audit trail break a guarantee if a commit is lost
    // (.claude/rules/sqlite-durability.md). Asserted on the opened database.
    const store = new SQLiteMissionStore(tmpDb());
    const db = rawDb(store);
    const sync = db.pragma('synchronous') as Array<{ synchronous: number }>;
    expect(sync[0]?.synchronous).toBe(2);
    const mode = db.pragma('journal_mode') as Array<{ journal_mode: string }>;
    expect(mode[0]?.journal_mode).toBe('wal');
    const busy = db.pragma('busy_timeout') as Array<{ timeout: number }>;
    expect(busy[0]?.timeout).toBe(5000);
    store.close();
  });

  it('stamps user_version 4 and reopening the same file is harmless', () => {
    const path = tmpDb();
    const first = new SQLiteMissionStore(path);
    first.insertMission(newMission());
    const version = (db: ReturnType<typeof rawDb>) =>
      (db.pragma('user_version') as Array<{ user_version: number }>)[0]?.user_version;
    expect(version(rawDb(first))).toBe(4);
    first.close();
    const second = new SQLiteMissionStore(path);
    expect(version(rawDb(second))).toBe(4);
    expect(second.getMission('m1')?.id).toBe('m1');
    second.close();
  });
});
