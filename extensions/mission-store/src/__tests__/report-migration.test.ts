import Database from '@ethosagent/sqlite';
import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, tmpDb } from './fixtures';

// v1 -> v2 (REPORTS_V2_MIGRATION, schema.ts): `reports` gains `attempts` and the `failed` state.
describe('reports v2 migration', () => {
  it('keeps v1 rows, defaults attempts to 0 and accepts the failed state', () => {
    const path = tmpDb();
    const old = new Database(path);
    old.exec(`CREATE TABLE reports (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('daily','milestone','retro','fyi','question')),
      period_start TEXT, period_end TEXT, facts_json TEXT NOT NULL, facts_sha256 TEXT NOT NULL, body_md TEXT,
      delivery_ref TEXT,
      state TEXT NOT NULL CHECK (state IN ('composed','sent','skipped_empty','owed')),
      created_at TEXT NOT NULL, sent_at TEXT
    ) STRICT;`);
    old
      .prepare(
        `INSERT INTO reports (id, mission_id, kind, facts_json, facts_sha256, state, created_at)
         VALUES ('r1','m1','daily','{}','x','composed','2026-12-01T00:00:00.000Z')`,
      )
      .run();
    old.pragma('user_version = 1');
    old.close();

    const store = new SQLiteMissionStore(path);
    store.insertMission(newMission());
    expect(store.listReports('m1')).toMatchObject([{ id: 'r1', state: 'composed', attempts: 0 }]);
    // The rebuilt table carries the claim lease columns.
    expect(
      store.claimReport('r1', { token: 't', now: 'a', until: 'b', countAttempt: true }),
    ).toMatchObject({
      claimToken: 't',
      attempts: 1,
    });
    const settled = store.settleReport('r1', { state: 'failed', attempts: 3 });
    expect(settled).toMatchObject({ state: 'failed', attempts: 3 });
    // A final row never changes again.
    expect(store.settleReport('r1', { state: 'sent' })).toBeNull();
    expect(store.listReports('m1')[0]).toMatchObject({ state: 'failed' });
    store.close();
  });
});
