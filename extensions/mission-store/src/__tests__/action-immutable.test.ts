import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, rawDb } from './fixtures';

const base = {
  missionId: 'm1',
  toolName: 'pr_open',
  actionClass: 'pr_open' as const,
  target: 'o/r#1',
  reversible: true,
  undoRecipeJson: '{"close":1}',
};

function open() {
  const store = new SQLiteMissionStore(':memory:');
  store.insertMission(newMission());
  return store;
}
const exec = (store: SQLiteMissionStore, sql: string) => rawDb(store).prepare(sql).run();

describe('action immutability (v3 triggers, UNIQUE key)', () => {
  it('refuses a reused idempotency key and a reused id, INSERT OR REPLACE included', () => {
    const s = open();
    s.recordActionIntent({ ...base, id: 'a1', eventId: 'e1', idempotencyKey: 'k1' });
    expect(() =>
      s.recordActionIntent({ ...base, id: 'a2', eventId: 'e2', idempotencyKey: 'k1' }),
    ).toThrow();
    expect(() => s.recordActionIntent({ ...base, id: 'a1', eventId: 'e3' })).toThrow();
    expect(() =>
      exec(
        s,
        `INSERT OR REPLACE INTO mission_actions (id, mission_id, tool_name, action_class, target, reversible, undo_recipe_json, state, event_id, created_at, idempotency_key)
         VALUES ('a9','m1','t','pr_open','x',1,'{}','intent','e','2026-12-01T00:00:00.000Z','k1')`,
      ),
    ).toThrow(/already exists/);
    expect(s.findActionByKey('k1')?.id).toBe('a1');
    // Rows without a key do not collide with each other.
    s.recordActionIntent({ ...base, id: 'b1', eventId: 'e4' });
    s.recordActionIntent({ ...base, id: 'b2', eventId: 'e5' });
  });

  it('refuses a change to identity columns and any DELETE', () => {
    const s = open();
    s.recordActionIntent({ ...base, id: 'a1', eventId: 'e1', idempotencyKey: 'k1' });
    for (const set of [
      "target = 'other'",
      "action_class = 'deploy'",
      "mission_id = 'm2'",
      'reversible = 0',
      "undo_recipe_json = '{}'",
      "event_id = 'x'",
      "idempotency_key = 'k2'",
    ])
      expect(() => exec(s, `UPDATE mission_actions SET ${set} WHERE id = 'a1'`), set).toThrow(
        /immutable/,
      );
    expect(() => exec(s, "DELETE FROM mission_actions WHERE id = 'a1'")).toThrow(/immutable/);
    expect(s.getAction('a1')).toMatchObject({ target: 'o/r#1', state: 'intent' });
  });

  it('a failed, undone or undo_failed row never changes again; transitions are legal only', () => {
    const s = open();
    for (const id of ['f', 'u', 'x', 'd']) s.recordActionIntent({ ...base, id, eventId: `e${id}` });
    expect(s.settleAction('f', { state: 'failed' })?.state).toBe('failed');
    expect(s.settleAction('u', { state: 'done' })?.state).toBe('done');
    expect(s.markUndone('u', 'undone')?.state).toBe('undone');
    expect(s.settleAction('x', { state: 'done' })?.state).toBe('done');
    expect(s.markUndone('x', 'undo_failed')?.state).toBe('undo_failed');
    for (const id of ['f', 'u', 'x']) {
      expect(() => exec(s, `UPDATE mission_actions SET cost_usd = 9 WHERE id = '${id}'`)).toThrow(
        /final/,
      );
      expect(() =>
        exec(s, `UPDATE mission_actions SET state = 'done' WHERE id = '${id}'`),
      ).toThrow();
    }
    // markUndone only from done; settle only from intent; no skipping steps.
    expect(s.markUndone('f', 'undone')).toBeNull();
    expect(s.markUndone('d', 'undone')).toBeNull();
    expect(() => exec(s, "UPDATE mission_actions SET state = 'undone' WHERE id = 'd'")).toThrow(
      /transition/,
    );
    expect(s.settleAction('u', { state: 'failed' })).toBeNull();
  });

  it('settle stores the result, bumpReconcile counts only intents, findBacklogByGoalId reads the unique goal', () => {
    const s = open();
    s.recordActionIntent({ ...base, id: 'a1', eventId: 'e1' });
    expect(s.bumpReconcile('a1')).toBe(1);
    expect(s.bumpReconcile('a1')).toBe(2);
    expect(
      s.settleAction('a1', { state: 'done', costUsd: 2, resultJson: '{"pr":1}' }),
    ).toMatchObject({
      resultJson: '{"pr":1}',
      costUsd: 2,
      reconcileAttempts: 2,
    });
    expect(s.bumpReconcile('a1')).toBeNull();
    s.insertBacklogItem({
      id: 'b1',
      missionId: 'm1',
      sourceKind: 'owner',
      title: 't',
      bodyMd: '',
      kind: 'code',
      rank: 1,
    });
    exec(s, "UPDATE backlog_items SET goal_id = 'g1' WHERE id = 'b1'");
    expect(s.findBacklogByGoalId('g1')?.id).toBe('b1');
    expect(s.findBacklogByGoalId('nope')).toBeNull();
  });

  it('listIntents returns only intents strictly older than the cutoff', () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const s = new SQLiteMissionStore(':memory:', { now: () => t });
    s.insertMission(newMission());
    s.recordActionIntent({ ...base, id: 'old', eventId: 'e1' });
    t += 60_000;
    s.recordActionIntent({ ...base, id: 'new', eventId: 'e2' });
    const cut = new Date(t).toISOString();
    expect(s.listIntents(cut).map((a) => a.id)).toEqual(['old']);
    s.settleAction('old', { state: 'done' });
    expect(s.listIntents(cut)).toEqual([]);
  });
});
