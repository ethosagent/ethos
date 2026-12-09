import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, rawDb } from './fixtures';

function seeded(): SQLiteMissionStore {
  const store = new SQLiteMissionStore(':memory:');
  store.insertMission(newMission());
  store.appendEvent({
    id: 'e1',
    missionId: 'm1',
    traceId: 'trace-m1',
    kind: 'decision',
    actor: 'owner:telegram:1',
    payloadJson: '{"verdict":"adopt"}',
    redacted: false,
  });
  store.appendEvent({
    id: 'e2',
    missionId: 'm1',
    traceId: 'trace-m1',
    parentId: 'e1',
    kind: 'goal',
    actor: 'mission:auto',
    refStore: 'goals',
    refId: 'G-1',
    payloadJson: '{}',
    redacted: true,
  });
  store.appendEvent({
    id: 'e3',
    missionId: 'm1',
    traceId: 'trace-m1',
    parentId: 'e2',
    kind: 'attempt',
    actor: 'mission:m1',
    payloadJson: '{}',
    redacted: false,
  });
  return store;
}

describe('mission_events is append-only', () => {
  it('refuses UPDATE and DELETE', () => {
    const store = seeded();
    const db = rawDb(store);
    expect(() => db.exec("UPDATE mission_events SET payload_json = '{}' WHERE id = 'e1'")).toThrow(
      /mission event is immutable/,
    );
    expect(() => db.exec("DELETE FROM mission_events WHERE id = 'e1'")).toThrow(
      /mission event is immutable/,
    );
    expect(store.listEvents('m1')).toHaveLength(3);
  });

  it('refuses INSERT OR REPLACE and leaves INSERT OR IGNORE a no-op', () => {
    const store = seeded();
    const db = rawDb(store);
    const cols = `(id, mission_id, trace_id, kind, actor, payload_json, redacted, at)`;
    expect(() =>
      db.exec(
        `INSERT OR REPLACE INTO mission_events ${cols} VALUES ('e1','m1','trace-m1','fyi','x','{"tampered":1}',0,'z')`,
      ),
    ).toThrow(/mission event is immutable/);
    expect(() =>
      db.exec(
        `INSERT OR IGNORE INTO mission_events ${cols} VALUES ('e1','m1','trace-m1','fyi','x','{"tampered":1}',0,'z')`,
      ),
    ).toThrow(/mission event is immutable/);
    expect(store.listEvents('m1')[0]?.payloadJson).toBe('{"verdict":"adopt"}');
    expect(store.listEvents('m1')).toHaveLength(3);
  });

  it('refuses an event that is its own parent', () => {
    const store = seeded();
    expect(() =>
      store.appendEvent({
        id: 'self',
        parentId: 'self',
        missionId: 'm1',
        traceId: 'trace-m1',
        kind: 'fyi',
        actor: 'system',
        payloadJson: '{}',
        redacted: false,
      }),
    ).toThrow(/its own parent/);
    expect(store.listEvents('m1')).toHaveLength(3);
  });

  it('lineage returns finitely on a parent cycle', () => {
    const store = new SQLiteMissionStore(':memory:');
    store.insertMission(newMission());
    const base = { missionId: 'm1', traceId: 'trace-m1', kind: 'fyi', actor: 'system' } as const;
    // Forward reference: a names b as parent before b exists, then b names a.
    store.appendEvent({ ...base, id: 'a', parentId: 'b', payloadJson: '{}', redacted: false });
    store.appendEvent({ ...base, id: 'b', parentId: 'a', payloadJson: '{}', redacted: false });
    expect(
      store
        .lineage('a')
        .map((e) => e.id)
        .sort(),
    ).toEqual(['a', 'b']);
  });

  it('listEvents({ limit }) returns the newest N, oldest first', () => {
    const store = new SQLiteMissionStore(':memory:');
    store.insertMission(newMission());
    for (const id of ['a', 'b', 'c', 'd']) {
      store.appendEvent({
        id,
        missionId: 'm1',
        traceId: 'trace-m1',
        kind: 'fyi',
        actor: 'system',
        payloadJson: '{}',
        redacted: false,
      });
    }
    expect(store.listEvents('m1', { limit: 2 }).map((e) => e.id)).toEqual(['c', 'd']);
    expect(store.listEvents('m1', { limit: 10 }).map((e) => e.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('round-trips refs, actor and redaction', () => {
    const e = seeded().listEvents('m1')[1];
    expect(e).toMatchObject({ refStore: 'goals', refId: 'G-1', redacted: true, parentId: 'e1' });
  });

  it('lineage walks the event and its descendants', () => {
    const store = seeded();
    expect(store.lineage('e1').map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    expect(store.lineage('e3').map((e) => e.id)).toEqual(['e3']);
  });
});
