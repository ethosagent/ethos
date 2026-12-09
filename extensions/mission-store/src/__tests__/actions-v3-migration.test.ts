import Database from '@ethosagent/sqlite';
import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { addEvent, newMission, rawDb, tmpDb } from './fixtures';

// v2 -> v3 (migrateActionsV3, schema.ts): mission_actions is rebuilt, mission_reservations gains columns.
const V2_TABLES = `CREATE TABLE mission_actions (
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
  ) STRICT;`;

function v2Db(): string {
  const path = tmpDb();
  const old = new Database(path);
  old.exec(V2_TABLES);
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
const triggers = (store: SQLiteMissionStore, table: string) =>
  (
    rawDb(store)
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?")
      .all(table) as Array<{ name: string }>
  )
    .map((r) => r.name)
    .sort();

describe('actions v3 migration', () => {
  it('keeps v2 rows in order, defaults the new columns and accepts git classes', () => {
    const store = new SQLiteMissionStore(v2Db());
    store.insertMission(newMission());
    expect(store.listActions('m1')).toMatchObject([
      {
        id: 'a1',
        state: 'done',
        idempotencyKey: null,
        resultJson: null,
        reconcileAttempts: 0,
        reservationId: null,
        holderPid: null,
        heartbeatAt: '2026-12-01T00:00:00.000Z',
      },
      { id: 'a2', state: 'intent', heartbeatAt: '2026-12-01T00:00:01.000Z' },
    ]);
    expect(store.listReservations('m1')).toMatchObject([
      { id: 'r1', state: 'held', spentUsd: null, holderPid: null },
    ]);
    const push = store.recordActionIntent({
      id: 'a3',
      missionId: 'm1',
      toolName: 'git',
      actionClass: 'git_push',
      target: 'main',
      reversible: false,
      eventId: addEvent(store, 'e3'),
      idempotencyKey: 'k',
    });
    expect(push.actionClass).toBe('git_push');
    expect(() =>
      store.recordActionIntent({
        ...push,
        id: 'a4',
        actionClass: 'git_merge',
        eventId: addEvent(store, 'e4'),
      }),
    ).toThrow(/already exists|UNIQUE/);
    // v3 ran, then v4 (backlog `plan` kind) on the way to the current version.
    expect(version(store)).toBe(4);
    store.close();
  });

  it('installs the triggers on the rebuilt tables and re-opening is a no-op', () => {
    const path = v2Db();
    new SQLiteMissionStore(path).close();
    const again = new SQLiteMissionStore(path);
    expect(triggers(again, 'mission_actions')).toEqual([
      'mission_actions_final',
      'mission_actions_immutable_cols',
      'mission_actions_insert_shape',
      'mission_actions_no_delete',
      'mission_actions_no_replace',
      'mission_actions_settled_frozen',
      'mission_actions_transition',
    ]);
    expect(triggers(again, 'mission_reservations')).toEqual([
      'mission_reservations_final',
      'mission_reservations_immutable_cols',
      'mission_reservations_no_delete',
      'mission_reservations_no_replace',
    ]);
    expect(() => rawDb(again).prepare("DELETE FROM mission_actions WHERE id = 'a1'").run()).toThrow(
      /immutable/,
    );
    expect(again.listActions('m1')).toHaveLength(2);
    again.close();
  });

  it('a fresh db is created at the current version with the v3 objects', () => {
    const store = new SQLiteMissionStore(':memory:');
    expect(version(store)).toBe(4);
    expect(triggers(store, 'mission_actions')).toHaveLength(7);
    expect(triggers(store, 'mission_reservations')).toHaveLength(4);
    store.close();
  });

  it('a failed migration leaves a v2 db untouched: no v3 trigger or index on the still-v2 tables', () => {
    const path = v2Db();
    // Break the migration step: a reservations table the ALTER cannot extend (column already exists
    // under another type is not possible), so poison mission_actions' rebuild instead with a row the
    // new CHECK refuses (negative cost).
    const raw = new Database(path);
    raw.exec("UPDATE mission_actions SET cost_usd = -1 WHERE id = 'a2'");
    raw.close();
    expect(() => new SQLiteMissionStore(path)).toThrow();
    const check = new Database(path);
    const version2 = (check.pragma('user_version') as Array<{ user_version: number }>)[0]
      ?.user_version;
    const objects = check
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('trigger','index') AND name LIKE '%mission_%'",
      )
      .all() as Array<{ name: string }>;
    expect(version2).toBe(2);
    expect(
      objects.filter((o) =>
        /^(mission_actions|mission_reservations)_|idx_mission_(actions|reservations)/.test(o.name),
      ),
    ).toEqual([]);
    // v2-era writes still work on the table.
    expect(() =>
      check.prepare("UPDATE mission_actions SET cost_usd = 3 WHERE id = 'a1'").run(),
    ).not.toThrow();
    check.close();
  });
});
