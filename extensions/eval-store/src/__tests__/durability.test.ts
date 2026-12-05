import type Database from '@ethosagent/sqlite';
import { describe, expect, it } from 'vitest';
import { SQLiteEvalStore } from '../index';

function syncPragma(store: SQLiteEvalStore): number {
  const db = (store as { db: Database.Database }).db;
  const rows = db.pragma('synchronous');
  if (typeof rows === 'number') return rows;
  if (Array.isArray(rows) && rows.length > 0) {
    const first = rows[0];
    if (first !== null && typeof first === 'object' && 'synchronous' in first) {
      const val = (first as { synchronous: unknown }).synchronous;
      if (typeof val === 'number') return val;
    }
  }
  return -1;
}

describe('SQLiteEvalStore — durability posture', () => {
  it('PRAGMA synchronous returns 2 (FULL)', () => {
    const store = new SQLiteEvalStore(':memory:');
    expect(syncPragma(store)).toBe(2);
    store.close();
  });
});
