import Database from '@ethosagent/sqlite';
import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, rawDb, tmpDb } from './fixtures';

// v2 -> v3 (migrateActionsV3, schema.ts): mission_actions is rebuilt, mission_reservations gains columns.
function v2Db(): string {
  const path = tmpDb();
  const old = new Database(path);
  old.exec(`CREATE TABLE mission_actions (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, goal_id TEXT, attempt_n INTEGER, tool_call_id TEXT,
    tool_name TEXT NOT NULL,
    action_class TEXT NOT NULL CHECK (action_class IN ('pr_open','pr_merge','deploy','rollback','repo_create',
      'service_create','workspace','spend','payment','outbound_message','delete_unowned','domain_purchase','dns_change','undo')),
    target TEXT NOT NULL, reversible INTEGER NOT NULL CHECK (reversible IN (0,1)), undo_recipe_json TEXT,
    state TEXT NOT NULL CHECK (state IN ('intent','done','failed','undone','undo_failed')),
    cost_usd REAL NOT NULL DEFAULT 0, parent_action_id TEXT, event_id TEXT NOT NULL,
    created_at TEXT NOT NULL, finished_at TEXT,
    CHECK (reversible = 0 OR undo_recipe_json IS NOT NULL)
  ) STRICT;
  CREATE TABLE mission_reservations (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, day TEXT NOT NULL, reserved_usd REAL NOT NULL,
    holder TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
  ) STRICT;`);
  old
    .prepare(
      `INSERT INTO mission_actions (id, mission_id, tool_name, action_class, target, reversible, state, event_id, created_at)
       VALUES ('a1','m1','pr_open','pr_open','o/r#1',0,'done','e1','2026-12-01T00:00:00.000Z'),
              ('a2','m1','pr_open','pr_open','o/r#2',0,'intent','e2','2026-12-01T00:00:01.000Z')`,
    )
    .run();
  old
    .prepare(
      `INSERT INTO mission_reservations VALUES ('r1','m1','2026-12-01',1.5,'pid:1','2026-12-01T00:00:00.000Z','2099-01-01T00:00:00.000Z')`,
    )
    .run();
  old.pragma('user_version = 2');
  old.close();
  return path;
}

const version = (store: SQLiteMissionStore) =>
  (rawDb(store).pragma('user_version') as Array<{ user_version: number }>)[0]?.user_version;

describe('actions v3 migration', () => {
  it('keeps v2 rows in order, defaults the new columns and accepts git classes', () => {
    const store = new SQLiteMissionStore(v2Db());
    store.insertMission(newMission());
    expect(store.listActions('m1')).toMatchObject([
      { id: 'a1', state: 'done', idempotencyKey: null, resultJson: null, reconcileAttempts: 0 },
      { id: 'a2', state: 'intent' },
    ]);
    expect(store.listReservations('m1')).toMatchObject([
      { id: 'r1', state: 'held', spentUsd: null },
    ]);
    const push = store.recordActionIntent({
      id: 'a3',
      missionId: 'm1',
      toolName: 'git',
      actionClass: 'git_push',
      target: 'main',
      reversible: false,
      eventId: 'e3',
      idempotencyKey: 'k',
    });
    expect(push.actionClass).toBe('git_push');
    expect(() =>
      store.recordActionIntent({ ...push, id: 'a4', actionClass: 'git_merge', eventId: 'e4' }),
    ).toThrow(/already exists|UNIQUE/);
    expect(version(store)).toBe(3);
    store.close();
  });

  it('installs the triggers on the rebuilt table and re-opening is a no-op', () => {
    const path = v2Db();
    new SQLiteMissionStore(path).close();
    const again = new SQLiteMissionStore(path);
    const names = (
      rawDb(again)
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'mission_actions'",
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(names.sort()).toEqual([
      'mission_actions_final',
      'mission_actions_immutable_cols',
      'mission_actions_no_delete',
      'mission_actions_no_replace',
      'mission_actions_transition',
    ]);
    expect(() => rawDb(again).prepare("DELETE FROM mission_actions WHERE id = 'a1'").run()).toThrow(
      /immutable/,
    );
    expect(again.listActions('m1')).toHaveLength(2);
    again.close();
  });

  it('a fresh db is created at v3 with the same objects', () => {
    const store = new SQLiteMissionStore(':memory:');
    expect(version(store)).toBe(3);
    const n = rawDb(store)
      .prepare(
        "SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'mission_actions'",
      )
      .get() as { n: number };
    expect(n.n).toBe(5);
    store.close();
  });
});
