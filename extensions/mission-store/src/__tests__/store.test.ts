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

describe('SQLiteMissionStore', () => {
  it('every table is STRICT', () => {
    const store = open();
    const tables = rawDb(store)
      .prepare(
        "SELECT name, sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as Array<{ name: string; sql: string }>;
    expect(tables.map((t) => t.name).sort()).toEqual(
      [
        'backlog_items',
        'milestones',
        'mission_actions',
        'mission_events',
        'mission_reservations',
        'mission_versions',
        'missions',
        'reports',
        'wakeups',
      ].sort(),
    );
    for (const t of tables) expect(t.sql.trimEnd(), t.name).toMatch(/\)\s*STRICT$/);
  });

  it('round-trips a mission and updates it', () => {
    const store = open();
    expect(store.getMission('m1')).toMatchObject({
      id: 'm1',
      grantVersion: 1,
      state: 'draft',
      pausedReason: null,
      createdAt: '2027-01-01T00:00:00.000Z',
    });
    const next = store.updateMission('m1', {
      state: 'paused',
      pausedReason: 'allowYolo off',
      level: 2,
    });
    expect(next).toMatchObject({ state: 'paused', pausedReason: 'allowYolo off', level: 2 });
    expect(store.listMissions({ state: 'paused' }).map((m) => m.id)).toEqual(['m1']);
    expect(store.listMissions({ state: 'active' })).toEqual([]);
    expect(store.getMission('nope')).toBeNull();
  });

  it('an action row with reversible=1 and no undo recipe is refused', () => {
    const store = open();
    const base = {
      missionId: 'm1',
      toolName: 'deploy',
      actionClass: 'deploy',
      target: 'vercel:habit-web',
      eventId: 'e1',
    } as const;
    expect(() => store.recordActionIntent({ ...base, id: 'a1', reversible: true })).toThrow(
      /CHECK/,
    );
    const ok = store.recordActionIntent({
      ...base,
      id: 'a2',
      reversible: true,
      undoRecipeJson: '{"rollback":"sha"}',
    });
    expect(ok).toMatchObject({ state: 'intent', reversible: true, finishedAt: null });
    expect(store.settleAction('a2', { state: 'done', costUsd: 1.5 })).toMatchObject({
      state: 'done',
      costUsd: 1.5,
    });
    // Already settled: a second settle changes nothing and returns null.
    expect(store.settleAction('a2', { state: 'failed' })).toBeNull();
    expect(store.listActions('m1').find((a) => a.id === 'a2')?.state).toBe('done');
    expect(store.settleAction('missing', { state: 'done' })).toBeNull();
    const irreversible = store.recordActionIntent({ ...base, id: 'a3', reversible: false });
    expect(irreversible.undoRecipeJson).toBeNull();
  });

  it('ordered reads tie-break on rowid', () => {
    const store = open();
    for (const id of ['b', 'a', 'c']) {
      store.insertBacklogItem({
        id,
        missionId: 'm1',
        sourceKind: 'owner',
        title: id,
        bodyMd: '',
        kind: 'code',
        rank: 1,
      });
      store.appendEvent({
        id: `e-${id}`,
        missionId: 'm1',
        traceId: 'trace-m1',
        kind: 'fyi',
        actor: 'system',
        payloadJson: '{}',
        redacted: false,
      });
    }
    expect(store.listBacklog('m1').map((b) => b.id)).toEqual(['b', 'a', 'c']);
    expect(store.listEvents('m1').map((e) => e.id)).toEqual(['e-b', 'e-a', 'e-c']);
  });

  it('round-trips milestones, wakeups, reservations and reports', () => {
    const store = open();
    store.insertVersion({
      missionId: 'm1',
      versionId: 'v0',
      ordinal: 0,
      title: 'v0',
      doneWhenMd: 'done',
    });
    store.insertMilestone({
      id: 'ms1',
      missionId: 'm1',
      versionId: 'v0',
      ordinal: 0,
      scopeJson: '{}',
    });
    expect(store.setMilestoneState('ms1', 'passed')).toMatchObject({
      state: 'passed',
      demoEvidenceIds: [],
      closedAt: '2027-01-01T00:00:00.000Z',
    });
    expect(store.listMilestones('m1', 'v0')).toHaveLength(1);
    store.insertWakeup({
      id: 'w1',
      missionId: 'm1',
      source: 'self',
      reason: 'check CI',
      fireAt: '2027-01-02T00:00:00.000Z',
      createdByEventId: 'e1',
    });
    expect(store.listWakeups('m1', 'pending')).toHaveLength(1);
    expect(store.listWakeups('m1', 'fired')).toHaveLength(0);
    store.insertReservation({
      id: 'r1',
      missionId: 'm1',
      day: '2027-01-01',
      reservedUsd: 2,
      holder: 'pid:1',
      expiresAt: '2027-01-01T01:00:00.000Z',
    });
    expect(store.listReservations('m1', '2027-01-01')).toHaveLength(1);
    store.insertReport({
      id: 'rp1',
      missionId: 'm1',
      kind: 'daily',
      factsJson: '{}',
      factsSha256: 'f'.repeat(64),
      state: 'composed',
    });
    expect(store.listReports('m1', 'daily')[0]).toMatchObject({ bodyMd: null, state: 'composed' });
  });
});

describe('updateMission personality and title', () => {
  it('patches personalityId and title', () => {
    const store = open();
    const m = store.updateMission('m1', { personalityId: 'writer', title: 'Renamed' });
    expect(m?.personalityId).toBe('writer');
    expect(m?.title).toBe('Renamed');
    store.close();
  });
});

describe('settleReport', () => {
  const composed = (store: ReturnType<typeof open>, id: string) =>
    store.insertReport({
      id,
      missionId: 'm1',
      kind: 'daily',
      factsJson: '{}',
      factsSha256: 'f'.repeat(64),
      state: 'composed',
    });

  it('attaches the body and moves a composed report on; a settled report is final', () => {
    const store = open();
    composed(store, 'rp1');
    expect(store.settleReport('rp1', { state: 'composed', bodyMd: 'Hello' })).toMatchObject({
      state: 'composed',
      bodyMd: 'Hello',
      deliveryRef: null,
    });
    const sent = store.settleReport('rp1', {
      state: 'sent',
      deliveryRef: 'local',
      sentAt: '2027-01-01T00:00:00.000Z',
    });
    expect(sent).toMatchObject({
      state: 'sent',
      bodyMd: 'Hello',
      deliveryRef: 'local',
      sentAt: '2027-01-01T00:00:00.000Z',
    });
    // Final: a second settle changes nothing and returns null (no CAS win, no event for the caller).
    expect(store.settleReport('rp1', { state: 'owed', bodyMd: 'Other' })).toBeNull();
    expect(store.listReports('m1')[0]).toMatchObject({ state: 'sent', bodyMd: 'Hello' });
    expect(store.settleReport('nope', { state: 'sent' })).toBeNull();
    store.close();
  });
});
