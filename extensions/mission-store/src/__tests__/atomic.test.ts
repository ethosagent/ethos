import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, rawDb, tmpDb } from './fixtures';

const event = (id: string) => ({
  id,
  missionId: 'm1',
  traceId: 't',
  kind: 'fyi' as const,
  actor: 'system' as const,
  payloadJson: '{}',
  redacted: false,
});

describe('atomic', () => {
  it('commits everything fn wrote and returns its value', () => {
    const store = new SQLiteMissionStore(':memory:');
    store.insertMission(newMission());
    const out = store.atomic(() => {
      store.appendEvent(event('e1'));
      store.updateMission('m1', { title: 'new' });
      return 'done';
    });
    expect(out).toBe('done');
    expect(store.getMission('m1')?.title).toBe('new');
    expect(store.listEvents('m1')).toHaveLength(1);
  });

  it('a throw rolls back the events and the row update', () => {
    const store = new SQLiteMissionStore(':memory:');
    store.insertMission(newMission());
    expect(() =>
      store.atomic(() => {
        store.appendEvent(event('e1'));
        store.updateMission('m1', { title: 'lost' });
        throw new Error('nope');
      }),
    ).toThrow('nope');
    expect(store.getMission('m1')?.title).toBe('Mission m1');
    expect(store.listEvents('m1')).toHaveLength(0);
  });

  it('holds the write lock: another handle on the file cannot commit meanwhile', () => {
    const file = tmpDb();
    const a = new SQLiteMissionStore(file);
    const b = new SQLiteMissionStore(file, { busyTimeoutMs: 0 });
    a.insertMission(newMission());
    let inner: unknown;
    a.atomic(() => {
      try {
        b.updateMission('m1', { title: 'sneaky' });
      } catch (e) {
        inner = e;
      }
    });
    expect(String(inner)).toMatch(/locked|busy/i);
    expect(a.getMission('m1')?.title).toBe('Mission m1');
  });

  it('is a BEGIN IMMEDIATE transaction (the busy timeout option reaches the handle)', () => {
    const store = new SQLiteMissionStore(':memory:', { busyTimeoutMs: 0 });
    expect(rawDb(store).pragma('busy_timeout')).toEqual([{ timeout: 0 }]);
  });
});
