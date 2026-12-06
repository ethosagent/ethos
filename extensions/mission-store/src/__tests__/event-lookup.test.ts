import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, rawDb } from './fixtures';

function open(): SQLiteMissionStore {
  const store = new SQLiteMissionStore(':memory:');
  store.insertMission(newMission('m1'));
  store.insertMission(newMission('m2'));
  return store;
}

const ev = (
  id: string,
  missionId: string,
  kind: 'would_build' | 'would_ship' | 'fyi',
  refId?: string,
) => ({
  id,
  missionId,
  traceId: `trace-${missionId}`,
  kind,
  actor: 'system' as const,
  payloadJson: '{}',
  redacted: false,
  ...(refId !== undefined ? { refStore: 'missions' as const, refId } : {}),
});

describe('mission event point lookups', () => {
  it('getEvent returns one event by id, or null', () => {
    const store = open();
    store.appendEvent(ev('e1', 'm1', 'fyi'));
    expect(store.getEvent('e1')).toMatchObject({ id: 'e1', missionId: 'm1', kind: 'fyi' });
    expect(store.getEvent('nope')).toBeNull();
  });

  it('hasEvent matches mission, kind and refId, nothing else', () => {
    const store = open();
    store.appendEvent(ev('e1', 'm1', 'would_build', 'i1'));
    expect(store.hasEvent('m1', 'would_build', 'i1')).toBe(true);
    expect(store.hasEvent('m1', 'would_ship', 'i1')).toBe(false);
    expect(store.hasEvent('m1', 'would_build', 'i2')).toBe(false);
    expect(store.hasEvent('m2', 'would_build', 'i1')).toBe(false);
  });

  it('hasEvent is served by an index on (mission_id, kind, ref_id)', () => {
    const store = open();
    const plan = rawDb(store)
      .prepare(
        'EXPLAIN QUERY PLAN SELECT 1 FROM mission_events WHERE mission_id = ? AND kind = ? AND ref_id = ? LIMIT 1',
      )
      .all('m1', 'would_build', 'i1') as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(' ')).toMatch(/USING (COVERING )?INDEX/);
  });

  it('stores the new event kinds', () => {
    const store = open();
    store.appendEvent(ev('e1', 'm1', 'would_ship', 'i1'));
    expect(store.listEvents('m1')[0]?.kind).toBe('would_ship');
  });
});

describe('mission reason codes', () => {
  it('round-trips paused and stop reason codes with their messages, and clears with null', () => {
    const store = open();
    const m = store.updateMission('m1', {
      state: 'paused',
      pausedReason: 'kill switch',
      pausedReasonCode: 'missions_disabled',
    });
    expect(m).toMatchObject({ pausedReason: 'kill switch', pausedReasonCode: 'missions_disabled' });
    const cleared = store.updateMission('m1', { pausedReason: null, pausedReasonCode: null });
    expect(cleared).toMatchObject({ pausedReason: null, pausedReasonCode: null });
    const ended = store.updateMission('m1', {
      state: 'ended',
      stopReason: 'done',
      stopReasonCode: 'stop_condition',
    });
    expect(ended).toMatchObject({ stopReason: 'done', stopReasonCode: 'stop_condition' });
  });
});
