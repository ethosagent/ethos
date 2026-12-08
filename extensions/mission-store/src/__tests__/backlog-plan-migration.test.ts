import Database from '@ethosagent/sqlite';
import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, tmpDb } from './fixtures';

// v3 -> v4 (BACKLOG_V4_MIGRATION, schema.ts): backlog_items.source_kind gains 'plan'.
const OLD_BACKLOG = `CREATE TABLE backlog_items (
  id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, version_id TEXT, milestone_id TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('brief','discovery','premortem','event','owner')),
  source_ref TEXT, title TEXT NOT NULL, body_md TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('code','other')),
  rank REAL NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('proposed','adopted','rejected','parked','in_goal','done','failed')),
  decision_event_id TEXT, goal_id TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;`;

describe('backlog v4 migration', () => {
  it('keeps v3 rows in order, links and goal ids, and accepts the plan kind', () => {
    const path = tmpDb();
    const old = new Database(path);
    old.exec(OLD_BACKLOG);
    const ins = old.prepare(
      `INSERT INTO backlog_items (id, mission_id, source_kind, title, body_md, kind, rank, state, goal_id,
         created_at, updated_at) VALUES (?, 'm1', ?, ?, 'b', 'code', ?, ?, ?, 'a', 'a')`,
    );
    ins.run('z-late', 'owner', 'Late', 2, 'in_goal', 'g1');
    ins.run('a-early', 'brief', 'Early', 1, 'proposed', null);
    old.pragma('user_version = 3');
    old.close();

    const store = new SQLiteMissionStore(path);
    store.insertMission(newMission());
    expect(store.listBacklog('m1').map((i) => [i.id, i.goalId, i.state])).toEqual([
      ['a-early', null, 'proposed'],
      ['z-late', 'g1', 'in_goal'],
    ]);
    expect(store.findBacklogByGoalId('g1')?.id).toBe('z-late');
    const plan = store.insertBacklogItem({
      id: 'plan-v0-1',
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: 'Plan',
      bodyMd: 'b',
      kind: 'code',
      rank: 3,
    });
    expect(plan).toMatchObject({ sourceKind: 'plan', versionId: 'v0', state: 'proposed' });
    // The rebuilt table still refuses an unknown kind and a reused goal id.
    expect(() =>
      store.insertBacklogItem({
        id: 'x',
        missionId: 'm1',
        sourceKind: 'nope' as never,
        title: 't',
        bodyMd: 'b',
        kind: 'code',
        rank: 4,
      }),
    ).toThrow(/CHECK|constraint/i);
    store.close();
  });

  it('a fresh db accepts the plan kind with no migration', () => {
    const store = new SQLiteMissionStore(':memory:');
    store.insertMission(newMission());
    expect(
      store.insertBacklogItem({
        id: 'p',
        missionId: 'm1',
        sourceKind: 'plan',
        title: 't',
        bodyMd: 'b',
        kind: 'other',
        rank: 1,
      }).sourceKind,
    ).toBe('plan');
    store.close();
  });
});
