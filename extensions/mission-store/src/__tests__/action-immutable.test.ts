import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { addEvent, newMission, rawDb } from './fixtures';

const base = {
  missionId: 'm1',
  toolName: 'pr_open',
  actionClass: 'pr_open' as const,
  target: 'o/r#1',
  reversible: true,
  undoRecipeJson: '{"close":1}',
};

function open(now?: () => number) {
  const store = new SQLiteMissionStore(':memory:', now ? { now } : {});
  store.insertMission(newMission());
  store.insertMission(newMission('m2'));
  return store;
}
const exec = (store: SQLiteMissionStore, sql: string, ...params: unknown[]) =>
  rawDb(store)
    .prepare(sql)
    .run(...params);
const intent = (s: SQLiteMissionStore, id: string, extra: Record<string, unknown> = {}) =>
  s.recordActionIntent({ ...base, id, eventId: addEvent(s, `ev-${id}`), ...extra });
const RAW_INSERT = `INSERT INTO mission_actions (id, mission_id, tool_name, action_class, target, reversible, state, event_id, created_at)
  VALUES (?, 'm1', 't', 'payment', 't', 0, ?, ?, '2026')`;

describe('action immutability (v3 triggers, UNIQUE key)', () => {
  it('refuses a reused idempotency key and a reused id, INSERT OR REPLACE and upsert included', () => {
    const s = open();
    intent(s, 'a1', { idempotencyKey: 'k1' });
    expect(() => intent(s, 'a2', { idempotencyKey: 'k1' })).toThrow();
    expect(() => s.recordActionIntent({ ...base, id: 'a1', eventId: addEvent(s, 'e3') })).toThrow();
    expect(() =>
      exec(
        s,
        `INSERT OR REPLACE INTO mission_actions (id, mission_id, tool_name, action_class, target, reversible, undo_recipe_json, state, event_id, created_at, idempotency_key)
         VALUES ('a9','m1','t','pr_open','x',1,'{}','intent','ev-a1','2026','k1')`,
      ),
    ).toThrow(/already exists/);
    expect(() =>
      exec(s, `${RAW_INSERT} ON CONFLICT(id) DO UPDATE SET cost_usd = 99`, 'a1', 'intent', 'ev-a1'),
    ).toThrow(/already exists/);
    expect(s.findActionByKey('k1')?.id).toBe('a1');
    // Rows without a key do not collide with each other.
    intent(s, 'b1');
    intent(s, 'b2');
  });

  it('an insert must be an intent whose event exists in the same mission, and whose hold is the same mission', () => {
    const s = open();
    expect(() => exec(s, RAW_INSERT, 'x1', 'done', 'ev-none')).toThrow(/intent with its event/);
    addEvent(s, 'ev-ok');
    expect(() => exec(s, RAW_INSERT, 'x2', 'done', 'ev-ok')).toThrow(/intent with its event/);
    addEvent(s, 'ev-m2', 'm2');
    expect(() => exec(s, RAW_INSERT, 'x3', 'intent', 'ev-m2')).toThrow(/intent with its event/);
    expect(() => s.recordActionIntent({ ...base, id: 'x4', eventId: 'ev-ghost' })).toThrow(
      /intent with its event/,
    );
    expect(() => exec(s, RAW_INSERT, 'x5', 'intent', 'ev-ok')).not.toThrow();
    expect(() => intent(s, 'x6', { reservationId: 'nope' })).toThrow(/reservation_not_held/);
  });

  it('refuses a change to identity columns (rowid included) and any DELETE', () => {
    const s = open();
    intent(s, 'a1', { idempotencyKey: 'k1', goalId: 'g', attemptN: 1, toolCallId: 'tc' });
    for (const set of [
      "target = 'other'",
      "action_class = 'deploy'",
      "mission_id = 'm2'",
      'reversible = 0',
      "undo_recipe_json = '{}'",
      "event_id = 'x'",
      "idempotency_key = 'k2'",
      "goal_id = 'other'",
      'attempt_n = 9',
      "tool_call_id = 'z'",
      'rowid = 999',
      "holder_token = 'x'",
      "reservation_id = 'x'",
    ])
      expect(() => exec(s, `UPDATE mission_actions SET ${set} WHERE id = 'a1'`), set).toThrow(
        /immutable/,
      );
    expect(() => exec(s, "DELETE FROM mission_actions WHERE id = 'a1'")).toThrow(/immutable/);
    expect(s.getAction('a1')).toMatchObject({ target: 'o/r#1', state: 'intent' });
  });

  it('a settled row keeps its cost, result and finish time (T1)', () => {
    const s = open();
    intent(s, 'a1');
    s.settleAction('a1', { state: 'done', costUsd: 5, resultJson: '{"pr":1}' });
    for (const set of [
      'cost_usd = 0',
      "result_json = '{}'",
      "finished_at = '1999'",
      'reconcile_attempts = 3',
    ])
      expect(() => exec(s, `UPDATE mission_actions SET ${set} WHERE id = 'a1'`), set).toThrow(
        /frozen/,
      );
    expect(s.getAction('a1')).toMatchObject({ costUsd: 5, resultJson: '{"pr":1}' });
    expect(s.markUndone('a1', 'undone')?.state).toBe('undone');
  });

  it('failed, undone, undo_failed and unresolved rows never change again; transitions are legal only', () => {
    const s = open();
    for (const id of ['f', 'u', 'x', 'd', 'r']) intent(s, id);
    expect(s.settleAction('f', { state: 'failed' })?.state).toBe('failed');
    expect(s.settleAction('u', { state: 'done' })?.state).toBe('done');
    expect(s.markUndone('u', 'undone')?.state).toBe('undone');
    expect(s.settleAction('x', { state: 'done' })?.state).toBe('done');
    expect(s.markUndone('x', 'undo_failed')?.state).toBe('undo_failed');
    expect(s.settleAction('r', { state: 'unresolved' })?.state).toBe('unresolved');
    for (const id of ['f', 'u', 'x', 'r']) {
      expect(() =>
        exec(s, `UPDATE mission_actions SET state = 'done' WHERE id = '${id}'`),
      ).toThrow();
      expect(() => exec(s, `UPDATE mission_actions SET cost_usd = 9 WHERE id = '${id}'`)).toThrow();
    }
    expect(s.markUndone('f', 'undone')).toBeNull();
    expect(s.markUndone('d', 'undone')).toBeNull();
    expect(() => exec(s, "UPDATE mission_actions SET state = 'undone' WHERE id = 'd'")).toThrow(
      /transition/,
    );
    expect(() =>
      exec(s, "UPDATE mission_actions SET state = 'unresolved' WHERE id = 'u'"),
    ).toThrow();
    expect(s.settleAction('u', { state: 'failed' })).toBeNull();
    expect(() => s.settleAction('d', { state: 'done', costUsd: -1 })).toThrow('invalid_cost');
    expect(() =>
      s.recordActionIntent({ ...base, id: 'neg', eventId: addEvent(s, 'ev-neg'), costUsd: -1 }),
    ).toThrow('invalid_cost');
  });

  it('settle stores the result; bumpReconcile counts only intents and stamps the time; heartbeat moves', () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const s = open(() => t);
    intent(s, 'a1');
    t += 1000;
    expect(s.bumpReconcile('a1')).toBe(1);
    expect(s.getAction('a1')?.lastReconcileAt).toBe(new Date(t).toISOString());
    expect(s.bumpReconcile('a1')).toBe(2);
    expect(s.heartbeatAction('a1')?.heartbeatAt).toBe(new Date(t).toISOString());
    expect(
      s.settleAction('a1', { state: 'done', costUsd: 2, resultJson: '{"pr":1}' }),
    ).toMatchObject({
      resultJson: '{"pr":1}',
      costUsd: 2,
      reconcileAttempts: 2,
    });
    expect(s.bumpReconcile('a1')).toBeNull();
    expect(s.heartbeatAction('a1')).toBeNull();
  });

  it('records the holder and a heartbeat; isHolderAlive knows this handle', () => {
    const s = open();
    const a = intent(s, 'a1');
    expect(a.holderPid).toBe(process.pid);
    expect(a.holderToken).toEqual(expect.any(String));
    expect(a.heartbeatAt).toBe(a.createdAt);
    expect(s.isHolderAlive(null, a.holderToken)).toBe(true);
    expect(s.isHolderAlive(null, null)).toBe(false);
    const dead = new SQLiteMissionStore(':memory:', { isPidAlive: () => false });
    expect(dead.isHolderAlive(99999, 'other-token')).toBe(false);
    expect(
      new SQLiteMissionStore(':memory:', { isPidAlive: () => true }).isHolderAlive(5, 'x'),
    ).toBe(true);
  });

  it('findBacklogByGoalId reads the unique goal; listIntents orders by heartbeat age', () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const s = open(() => t);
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
    intent(s, 'old');
    t += 60_000;
    intent(s, 'new');
    const cut = new Date(t).toISOString();
    expect(s.listIntents(cut).map((a) => a.id)).toEqual(['old']);
    s.heartbeatAction('old');
    expect(s.listIntents(cut)).toEqual([]);
    expect(s.listOpenIntents().map((a) => a.id)).toEqual(['old', 'new']);
  });
});
