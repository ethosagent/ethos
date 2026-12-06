import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission } from './fixtures';

describe('mission row guards', () => {
  it('insertMission only accepts draft', () => {
    const store = new SQLiteMissionStore(':memory:');
    expect(() => store.insertMission(newMission('m1', { state: 'active' as never }))).toThrow(
      'insert_state_invalid',
    );
    expect(store.getMission('m1')).toBeNull();
    expect(store.insertMission(newMission('m2', { state: 'draft' })).state).toBe('draft');
  });

  it('the schema refuses an unknown pause or stop code', () => {
    const store = new SQLiteMissionStore(':memory:');
    store.insertMission(newMission('m1'));
    expect(() =>
      store.updateMission('m1', { pausedReasonCode: 'anything_goes' as never, pausedReason: 'x' }),
    ).toThrow();
    expect(() =>
      store.updateMission('m1', { stopReasonCode: 'bogus' as never, stopReason: 'x' }),
    ).toThrow();
    expect(store.updateMission('m1', { pausedReasonCode: 'owner_paused' })?.pausedReasonCode).toBe(
      'owner_paused',
    );
    expect(store.updateMission('m1', { stopReasonCode: 'owner_stopped' })?.stopReasonCode).toBe(
      'owner_stopped',
    );
  });
});
