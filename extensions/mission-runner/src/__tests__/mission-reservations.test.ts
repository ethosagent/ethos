import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { describe, expect, it } from 'vitest';
import { createMissionLedgerView, createMissionStoreView } from '../store-view';
import { ledgerSetup, T0 } from './ledger-fixtures';

const DAY = '2026-12-01';

describe('MissionBudget', () => {
  it('reserve, settle and release against the caps it is given', async () => {
    const { budget, store } = ledgerSetup();
    const b = budget(async () => ({ dayUsd: 5, totalUsd: 8, oneOffMaxUsd: 4 }));
    const r1 = await b.reserve({
      missionId: 'm1',
      day: DAY,
      usd: 4,
      holder: `pid:${process.pid}`,
      ttlMs: 60_000,
    });
    expect(r1).toMatchObject({ ok: true, reservation: { state: 'held', reservedUsd: 4 } });
    expect(
      await b.reserve({ missionId: 'm1', day: DAY, usd: 5, holder: 'pid:1', ttlMs: 1 }),
    ).toMatchObject({ ok: false, code: 'one_off_cap' });
    expect(
      await b.reserve({ missionId: 'm1', day: DAY, usd: 2, holder: 'pid:1', ttlMs: 1 }),
    ).toMatchObject({ ok: false, code: 'day_cap' });
    if (!r1.ok) throw new Error('x');
    expect(b.settle(r1.reservation.id, 3)).toMatchObject({ state: 'spent', spentUsd: 3 });
    expect(
      await b.reserve({
        missionId: 'm1',
        day: DAY,
        usd: 2,
        holder: `pid:${process.pid}`,
        ttlMs: 60_000,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await b.reserve({
        missionId: 'm1',
        day: '2026-12-02',
        usd: 4,
        holder: `pid:${process.pid}`,
        ttlMs: 60_000,
      }),
    ).toMatchObject({ ok: false, code: 'total_cap' });
    expect(store.spentToday(DAY, 'm1')).toEqual({ spentUsd: 3, heldUsd: 2 });
  });

  it('absent grant spend (dayUsd 0) refuses any spend', async () => {
    const { budget } = ledgerSetup();
    const b = budget(async () => ({ dayUsd: 0 }));
    expect(
      await b.reserve({ missionId: 'm1', day: DAY, usd: 0.01, holder: 'pid:1', ttlMs: 1 }),
    ).toMatchObject({ ok: false, code: 'day_cap' });
  });

  it('two budgets over two store handles on one file share the cross-mission ceiling', async () => {
    const { tmpdir } = await import('node:os');
    const { mkdtempSync } = await import('node:fs');
    const { join } = await import('node:path');
    const file = join(mkdtempSync(join(tmpdir(), 'budget-')), 'missions.db');
    const now = () => T0;
    const a = new SQLiteMissionStore(file, { now });
    const bStore = new SQLiteMissionStore(file, { now });
    const first = ledgerSetup({ store: a });
    const second = ledgerSetup({ store: bStore });
    const caps = async () => ({ dayUsd: 10, globalDayUsd: 10 });
    const results = await Promise.all([
      first
        .budget(caps)
        .reserve({
          missionId: 'm1',
          day: DAY,
          usd: 6,
          holder: `pid:${process.pid}`,
          ttlMs: 60_000,
        }),
      second
        .budget(caps)
        .reserve({
          missionId: 'm1',
          day: DAY,
          usd: 6,
          holder: `pid:${process.pid}`,
          ttlMs: 60_000,
        }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ code: 'day_cap' });
  });

  it('the views: the general view has no action or reservation writer; the ledger view has no row writer', () => {
    const store = new SQLiteMissionStore(':memory:');
    const general = createMissionStoreView(store);
    for (const name of [
      'recordActionIntent',
      'settleAction',
      'markUndone',
      'bumpReconcile',
      'insertReservation',
      'reserveBudget',
      'settleReservation',
      'releaseReservation',
      'atomic',
      'appendEvent',
    ])
      expect(Reflect.has(general, name), name).toBe(false);
    const ledgerView = createMissionLedgerView(store);
    for (const name of [
      'updateMission',
      'appendEvent',
      'close',
      'insertMission',
      'insertReservation',
    ])
      expect(Reflect.has(ledgerView, name), name).toBe(false);
    expect(Reflect.has(ledgerView, 'atomic')).toBe(true);
  });
});
