import { describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission, tmpDb } from './fixtures';

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-01T00:10:00.000Z';
const T2 = '2026-12-01T00:20:00.000Z';

function seeded(path = ':memory:'): SQLiteMissionStore {
  const store = new SQLiteMissionStore(path);
  store.insertMission(newMission());
  store.insertReport({
    id: 'r1',
    missionId: 'm1',
    kind: 'daily',
    factsJson: '{}',
    factsSha256: 'x',
    state: 'composed',
  });
  return store;
}

// claimReport and the token CAS in settleReport: the store-level backstop of the report claim
// (`MissionReporter`, extensions/mission-runner/src/tell/reporter.ts).
describe('report claims', () => {
  it('a live lease blocks a second claim; an expired one does not; each claim counts an attempt', () => {
    const store = seeded();
    const a = store.claimReport('r1', { token: 'A', now: T0, until: T1, countAttempt: true });
    expect(a).toMatchObject({ claimToken: 'A', claimedUntil: T1, attempts: 1 });
    expect(
      store.claimReport('r1', { token: 'B', now: T0, until: T2, countAttempt: true }),
    ).toBeNull();
    expect(store.listReports('m1')[0]).toMatchObject({ claimToken: 'A', attempts: 1 });
    const b = store.claimReport('r1', { token: 'B', now: T1, until: T2, countAttempt: true });
    expect(b).toMatchObject({ claimToken: 'B', attempts: 2 });
    store.close();
  });

  it('the holder renews its own lease without counting; a settle by another token changes nothing', () => {
    const store = seeded();
    store.claimReport('r1', { token: 'A', now: T0, until: T1, countAttempt: true });
    expect(
      store.claimReport('r1', { token: 'A', now: T0, until: T2, countAttempt: false }),
    ).toMatchObject({ claimedUntil: T2, attempts: 1 });
    expect(store.settleReport('r1', { state: 'sent', claimToken: 'B' })).toBeNull();
    expect(store.listReports('m1')[0]).toMatchObject({ state: 'composed', claimToken: 'A' });
    expect(store.settleReport('r1', { state: 'sent', claimToken: 'A' })).toMatchObject({
      state: 'sent',
      claimToken: null,
      claimedUntil: null,
    });
    store.close();
  });

  it('settleReport returns null when no row changed, and a renew keeps the claim', () => {
    const store = seeded();
    store.claimReport('r1', { token: 'A', now: T0, until: T1, countAttempt: true });
    expect(
      store.settleReport('r1', { state: 'composed', bodyMd: 'b', claimToken: 'A', renewUntil: T2 }),
    ).toMatchObject({ bodyMd: 'b', claimToken: 'A', claimedUntil: T2 });
    store.settleReport('r1', { state: 'sent', claimToken: 'A' });
    expect(store.settleReport('r1', { state: 'failed' })).toBeNull();
    expect(
      store.claimReport('r1', { token: 'C', now: T2, until: T2, countAttempt: true }),
    ).toBeNull();
    store.close();
  });

  it('two handles on one file cannot both claim the row', () => {
    const path = tmpDb();
    const a = seeded(path);
    const b = new SQLiteMissionStore(path);
    const wins = [
      a.claimReport('r1', { token: 'A', now: T0, until: T1, countAttempt: true }),
      b.claimReport('r1', { token: 'B', now: T0, until: T1, countAttempt: true }),
    ].filter((r) => r !== null);
    expect(wins).toHaveLength(1);
    a.close();
    b.close();
  });
});
