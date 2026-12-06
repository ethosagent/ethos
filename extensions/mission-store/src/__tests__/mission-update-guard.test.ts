import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, rawDb } from './fixtures';

function open(): SQLiteMissionStore {
  const store = new SQLiteMissionStore(':memory:', {
    now: () => Date.parse('2027-01-01T00:00:00Z'),
  });
  store.insertMission(newMission());
  return store;
}

describe('updateMission guard (compare-and-set on charter_sha256)', () => {
  it('applies while the row still carries the expected sha', () => {
    const store = open();
    const sha = store.getMission('m1')?.charterSha256 ?? '';
    const m = store.updateMission(
      'm1',
      { title: 'ok', charterSha256: 'b'.repeat(64) },
      { charterSha256: sha },
    );
    expect(m).toMatchObject({ title: 'ok', charterSha256: 'b'.repeat(64) });
  });

  it('changes nothing and returns null when the sha moved', () => {
    const store = open();
    const m = store.updateMission('m1', { title: 'lost' }, { charterSha256: 'c'.repeat(64) });
    expect(m).toBeNull();
    expect(store.getMission('m1')?.title).toBe('Mission m1');
  });

  it('an unguarded update still works', () => {
    const store = open();
    expect(store.updateMission('m1', { title: 'plain' })?.title).toBe('plain');
  });
});

describe('terminal rows are immutable in the store (BEFORE UPDATE trigger)', () => {
  for (const state of ['stopped', 'ended'] as const) {
    it(`a ${state} row refuses any update, by the store method and by raw SQL`, () => {
      const store = open();
      store.updateMission('m1', { state });
      expect(() => store.updateMission('m1', { title: 'revive' })).toThrow(/terminal/);
      expect(() => store.updateMission('m1', { state: 'active' })).toThrow(/terminal/);
      expect(() =>
        rawDb(store).prepare("UPDATE missions SET level = 4 WHERE id = 'm1'").run(),
      ).toThrow(/terminal/);
      expect(store.getMission('m1')).toMatchObject({ state, title: 'Mission m1', level: 1 });
    });
  }

  it('moving into a terminal state is still allowed, and other missions are unaffected', () => {
    const store = open();
    store.insertMission(newMission('m2'));
    store.updateMission('m1', { state: 'stopped' });
    expect(store.updateMission('m2', { title: 'fine' })?.title).toBe('fine');
  });
});

describe('N-3: an empty patch still honours the guard', () => {
  it('returns null on a stale guard and the row on a matching one', () => {
    const store = open();
    const sha = store.getMission('m1')?.charterSha256 ?? '';
    expect(store.updateMission('m1', {}, { charterSha256: 'stale' })).toBeNull();
    expect(store.updateMission('m1', {}, { charterSha256: sha })?.id).toBe('m1');
    expect(store.updateMission('nope', {}, { charterSha256: sha })).toBeNull();
  });
});

describe('N-5: a terminal mission cannot be deleted or replaced', () => {
  it('refuses DELETE of a terminal row and INSERT OR REPLACE over any existing id', () => {
    const store = open();
    const db = rawDb(store);
    const replace = `INSERT OR REPLACE INTO missions (id, personality_id, title, charter_path, charter_sha256,
      grant_version, level, mode, state, trace_id, created_at, updated_at)
      SELECT id, personality_id, title, charter_path, charter_sha256, grant_version, 4, 'yolo', 'active',
      trace_id, created_at, updated_at FROM missions WHERE id = 'm1'`;
    expect(() => db.exec(replace)).toThrow(/already exists/);
    store.updateMission('m1', { state: 'stopped', stopReasonCode: 'owner_stopped' });
    expect(() => db.exec("DELETE FROM missions WHERE id = 'm1'")).toThrow(/terminal/);
    expect(() => db.exec(replace)).toThrow(/already exists/);
    expect(store.getMission('m1')).toMatchObject({ state: 'stopped', level: 1, mode: 'standard' });
  });
});
