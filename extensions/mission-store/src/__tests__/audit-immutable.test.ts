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
