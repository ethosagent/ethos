import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { describe, expect, it } from 'vitest';
import { createMissionLedgerView, createMissionStoreView } from '../store-view';
import { DAY, fyis, ledgerSetup, T0 } from './ledger-fixtures';

const reserve = (usd: number, missionId = 'm1') => ({
  missionId,
  actor: 'mission:m1' as const,
  usd,
  ttlMs: 60_000,
});

describe('MissionBudget', () => {
  it('reserve, settle and release against the caps it is given, each with an event', async () => {
    const { budget: _b, store, mkBudget } = ledgerSetup();
    const b = mkBudget(async () => ({
      dayUsd: 5,
      totalUsd: 8,
      oneOffMaxUsd: 4,
      globalDayUsd: 100,
    }));
    const r1 = await b.reserve(reserve(4));
    expect(r1).toMatchObject({
      ok: true,
      reservation: { state: 'held', reservedUsd: 4, day: DAY },
    });
    expect(await b.reserve(reserve(5))).toMatchObject({ ok: false, code: 'one_off_cap' });
    expect(await b.reserve(reserve(2))).toMatchObject({ ok: false, code: 'day_cap' });
    if (!r1.ok) throw new Error('x');
    expect(b.settle(r1.reservation.id, 3, 'mission:m1')).toMatchObject({
      state: 'spent',
      spentUsd: 3,
    });
    expect(await b.reserve(reserve(2))).toMatchObject({ ok: true });
    expect(store.spentToday(DAY, 'm1')).toEqual({ spentUsd: 3, heldUsd: 2 });
    expect(fyis(store, 'budget_reserved')).toHaveLength(2);
    expect(fyis(store, 'budget_refused')).toHaveLength(2);
    expect(fyis(store, 'budget_spent')).toHaveLength(1);
    const r3 = await b.reserve(reserve(0));
    if (!r3.ok) throw new Error('x');
    expect(b.release(r3.reservation.id, 'mission:m1')?.state).toBe('released');
    expect(fyis(store, 'budget_released')).toHaveLength(1);
    expect(b.release(r3.reservation.id, 'mission:m1')).toBeNull();
  });

  it('S7: settling above the hold is allowed and evented as budget_overspent', async () => {
    const { budget, store } = ledgerSetup({ caps: { dayUsd: 10, globalDayUsd: 100 } });
    const r = await budget.reserve(reserve(2));
    if (!r.ok) throw new Error('x');
    expect(budget.settle(r.reservation.id, 3.5, 'mission:m1')).toMatchObject({ spentUsd: 3.5 });
    const over = fyis(store, 'budget_overspent');
    expect(over).toHaveLength(1);
    expect(JSON.parse(over[0]?.payloadJson ?? '{}')).toMatchObject({
      reservedUsd: 2,
      spentUsd: 3.5,
    });
    expect(budget.settle(r.reservation.id, 1, 'mission:m1')).toBeNull();
    expect(fyis(store, 'budget_overspent')).toHaveLength(1);
  });

  it('absent grant spend (dayUsd 0) refuses any spend; an absent global ceiling fails closed', async () => {
    const { mkBudget } = ledgerSetup();
    expect(
      await mkBudget(async () => ({ dayUsd: 0, globalDayUsd: 10 })).reserve(reserve(0.01)),
    ).toMatchObject({ ok: false, code: 'day_cap' });
    expect(await mkBudget(async () => ({ dayUsd: 10 })).reserve(reserve(1))).toMatchObject({
      ok: false,
      code: 'no_global_ceiling',
    });
  });

  it('B3: non-finite caps throw and write nothing, not even an event', async () => {
    const { mkBudget, store } = ledgerSetup();
    await expect(
      mkBudget(async () => ({ dayUsd: Number.NaN, globalDayUsd: 10 })).reserve(reserve(1e6)),
    ).rejects.toThrow('invalid_caps');
    await expect(mkBudget(async () => ({}) as never).reserve(reserve(1e6))).rejects.toThrow(
      'invalid_caps',
    );
    expect(store.listReservations('m1')).toEqual([]);
    expect(store.listEvents('m1')).toEqual([]);
  });

  it('two budgets over two store handles on one file share the cross-mission ceiling', async () => {
    const { tmpdir } = await import('node:os');
    const { mkdtempSync } = await import('node:fs');
    const { join } = await import('node:path');
    const file = join(mkdtempSync(join(tmpdir(), 'budget-')), 'missions.db');
    const now = () => T0;
    const a = new SQLiteMissionStore(file, { now });
    const bStore = new SQLiteMissionStore(file, { now });
    const first = ledgerSetup({ store: a, idPrefix: 'a-' });
    const second = ledgerSetup({ store: bStore, idPrefix: 'b-' });
    const caps = async () => ({ dayUsd: 10, globalDayUsd: 10 });
    const results = await Promise.all([
      first.mkBudget(caps).reserve(reserve(6)),
      second.mkBudget(caps).reserve(reserve(6)),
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
      'heartbeatAction',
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
