import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, rawDb } from './fixtures';

function seeded(): SQLiteMissionStore {
  const store = new SQLiteMissionStore(':memory:', {
    now: () => Date.parse('2027-01-01T00:00:00Z'),
  });
  store.insertMission(newMission());
  store.insertVersion({
    missionId: 'm1',
    versionId: 'v0',
    ordinal: 0,
    title: 'v0',
    doneWhenMd: 'done',
  });
  return store;
}

describe('mission version spec lock', () => {
  it('a locked version spec cannot change', () => {
    const store = seeded();
    const locked = store.lockVersionSpec('m1', 'v0', {
      specJson: '{"a":1}',
      specSha256: 'b'.repeat(64),
    });
    expect(locked).toMatchObject({
      state: 'locked',
      specJson: '{"a":1}',
      lockedAt: '2027-01-01T00:00:00.000Z',
    });
    expect(() =>
      store.lockVersionSpec('m1', 'v0', { specJson: '{"a":2}', specSha256: 'c'.repeat(64) }),
    ).toThrow(/mission version spec is locked/);
    expect(() =>
      rawDb(store).exec("UPDATE mission_versions SET spec_json = 'x' WHERE version_id = 'v0'"),
    ).toThrow(/mission version spec is locked/);
    expect(store.getVersion('m1', 'v0')?.specJson).toBe('{"a":1}');
  });

  it('other columns still move after the lock', () => {
    const store = seeded();
    store.lockVersionSpec('m1', 'v0', { specJson: '{}', specSha256: 'b'.repeat(64) });
    expect(store.setVersionState('m1', 'v0', 'in_progress')?.state).toBe('in_progress');
    expect(store.listVersions('m1')).toHaveLength(1);
  });
});
