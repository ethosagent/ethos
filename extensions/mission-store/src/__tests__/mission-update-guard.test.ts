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
