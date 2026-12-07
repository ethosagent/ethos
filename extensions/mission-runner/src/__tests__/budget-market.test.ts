import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import type { MissionBudgetCaps } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  MARKET_FLOOR,
  MissionBudget,
  type MissionProgress,
  missionProgressPoints,
  progressShares,
  type ReserveInput,
} from '../act/budget';
import { DAY, ledgerSetup, T0 } from './ledger-fixtures';

const prog = (missionId: string, over: Partial<MissionProgress> = {}): MissionProgress => ({
  missionId,
  spentUsd: 10,
  achievedVersions: 0,
  passedMilestones: 0,
  doneBacklog: 0,
  ...over,
});
const marketSetup = () => {
  const s = ledgerSetup();
  return (
    caps: () => Promise<MissionBudgetCaps>,
    market: { progress: () => Promise<MissionProgress[]> },
  ) =>
    new MissionBudget({
      store: s.lstore,
      audit: s.audit,
      caps,
      now: () => s.clock.t,
      market,
    });
};
const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
const reserve = (usd: number, missionId: string): ReserveInput => ({
  missionId,
  actor: 'system',
  usd,
  ttlMs: 60_000,
});

describe('progressShares (pure)', () => {
  it('equal spend, different progress: more progress per dollar gets the bigger share', () => {
    const s = progressShares([
      prog('m1', { passedMilestones: 4 }),
      prog('m2', { passedMilestones: 1 }),
    ]);
    expect(s.get('m1') ?? 0).toBeGreaterThan(s.get('m2') ?? 0);
    expect(sum(s)).toBeCloseTo(1, 10);
  });

  it('equal progress, more spend: the cheaper mission gets the bigger share', () => {
    const s = progressShares([
      prog('m1', { spentUsd: 5, doneBacklog: 3 }),
      prog('m2', { spentUsd: 50, doneBacklog: 3 }),
    ]);
    expect(s.get('m1') ?? 0).toBeGreaterThan(s.get('m2') ?? 0);
  });

  it('no mission falls below the 10% floor, and the shares sum to 1', () => {
    const s = progressShares([
      prog('m1', { spentUsd: 0, achievedVersions: 50 }),
      prog('m2', { spentUsd: 500 }),
      prog('m3', { spentUsd: 500 }),
    ]);
    for (const v of s.values()) expect(v).toBeGreaterThanOrEqual(MARKET_FLOOR - 1e-12);
    expect(sum(s)).toBeCloseTo(1, 10);
    expect(s.get('m1') ?? 0).toBeGreaterThan(0.5);
  });

  it('10 or more missions: progress still moves shares, floor shrinks to 1/(2n), sum <= 1', () => {
    const many = Array.from({ length: 10 }, (_, i) =>
      prog(`m${i}`, { spentUsd: 1, achievedVersions: i === 9 ? 20 : 0 }),
    );
    const s = progressShares(many);
    expect(s.size).toBe(10);
    expect(s.get('m9') ?? 0).toBeGreaterThan(s.get('m0') ?? 1);
    for (const v of s.values()) expect(v).toBeGreaterThanOrEqual(1 / 20 - 1e-12);
    expect(sum(s)).toBeLessThanOrEqual(1 + 1e-9);
    const twelve = progressShares(
      Array.from({ length: 12 }, (_, i) => prog(`n${i}`, { achievedVersions: i })),
    );
    expect(twelve.get('n11') ?? 0).toBeGreaterThan(twelve.get('n0') ?? 1);
    expect(sum(twelve)).toBeLessThanOrEqual(1 + 1e-9);
  });

  it('non-finite or huge inputs fall to the floor share and never poison the rest', () => {
    const s = progressShares([
      prog('a', { achievedVersions: 1e308, doneBacklog: 1e308 }),
      prog('b', { spentUsd: Number.POSITIVE_INFINITY, achievedVersions: Number.POSITIVE_INFINITY }),
      prog('c', { spentUsd: 1e308, passedMilestones: 1e308 }),
      prog('d', { achievedVersions: 3 }),
    ]);
    for (const v of s.values()) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(MARKET_FLOOR - 1e-12);
    }
    expect(s.get('a')).toBeCloseTo(MARKET_FLOOR, 10);
    expect(sum(s)).toBeLessThanOrEqual(1 + 1e-9);
  });

  it('duplicate missionIds count once (first wins), so shares sum to at most 1', () => {
    const s = progressShares([
      prog('m1', { achievedVersions: 2 }),
      prog('m1', { achievedVersions: 90 }),
      prog('m2'),
    ]);
    expect(s.size).toBe(2);
    expect(sum(s)).toBeCloseTo(1, 10);
    expect(s.get('m1')).toBeCloseTo(
      progressShares([prog('m1', { achievedVersions: 2 }), prog('m2')]).get('m1') ?? -1,
      10,
    );
  });

  it('held dollars count as cost: the same progress with more held gets the smaller share', () => {
    const s = progressShares([
      prog('m1', { spentUsd: 5, heldUsd: 0, doneBacklog: 3 }),
      prog('m2', { spentUsd: 5, heldUsd: 50, doneBacklog: 3 }),
    ]);
    expect(s.get('m1') ?? 0).toBeGreaterThan(s.get('m2') ?? 1);
  });

  it('one mission gets everything; none gets an empty map; NaN or negative inputs count as 0', () => {
    expect(progressShares([prog('m1')]).get('m1')).toBe(1);
    expect(progressShares([]).size).toBe(0);
    expect(
      missionProgressPoints(prog('m1', { achievedVersions: -3, doneBacklog: Number.NaN })),
    ).toBe(0);
    expect(sum(progressShares([prog('a', { spentUsd: Number.NaN }), prog('b')]))).toBeCloseTo(
      1,
      10,
    );
  });

  it('weights: an achieved version outweighs a passed milestone outweighs a done item', () => {
    const p = (o: Partial<MissionProgress>) => missionProgressPoints(prog('m', o));
    expect(p({ achievedVersions: 1 })).toBeGreaterThan(p({ passedMilestones: 1 }));
    expect(p({ passedMilestones: 1 })).toBeGreaterThan(p({ doneBacklog: 1 }));
  });
});

describe('MissionBudget.shares and the market cap', () => {
  it('shares() reads the progress provider and returns the pure result', async () => {
    const mkBudget = marketSetup();
    const b = mkBudget(async () => ({ dayUsd: 100, globalDayUsd: 100 }), {
      progress: async () => [prog('m1', { passedMilestones: 4 }), prog('m2')],
    });
    const s = await b.shares();
    expect(s.get('m1') ?? 0).toBeGreaterThan(s.get('m2') ?? 0);
    expect(sum(s)).toBeCloseTo(1, 10);
  });

  it('shares() without a provider is empty', async () => {
    const { budget } = ledgerSetup();
    expect((await budget.shares()).size).toBe(0);
  });

  it('reserve caps a mission day at share x missions.maxUsdPerDay (refused as day_cap)', async () => {
    const mkBudget = marketSetup();
    const b = mkBudget(async () => ({ dayUsd: 100, globalDayUsd: 100 }), {
      progress: async () => [prog('m1', { achievedVersions: 10 }), prog('m2')],
    });
    const shares = await b.shares();
    const cap1 = (shares.get('m1') ?? 0) * 100;
    const cap2 = (shares.get('m2') ?? 0) * 100;
    expect(cap2).toBeGreaterThanOrEqual(10 - 1e-9);
    expect(cap1).toBeGreaterThan(cap2);
    const over = await b.reserve(reserve(cap2 + 1, 'm2'));
    expect(over).toMatchObject({ ok: false, code: 'day_cap' });
    if (!over.ok) expect(over.capUsd).toBeCloseTo(cap2, 6);
    expect(await b.reserve(reserve(cap2 - 0.01, 'm2'))).toMatchObject({ ok: true });
    expect(await b.reserve(reserve(cap2 + 1, 'm1'))).toMatchObject({ ok: true });
  });

  it('the share only lowers the grant cap, never raises it', async () => {
    const mkBudget = marketSetup();
    const b = mkBudget(async () => ({ dayUsd: 2, globalDayUsd: 100 }), {
      progress: async () => [prog('m1')],
    });
    expect(await b.reserve(reserve(3, 'm1'))).toMatchObject({
      ok: false,
      code: 'day_cap',
      capUsd: 2,
    });
  });

  it('a mission absent from progress() is capped at the floor share, not its full grant', async () => {
    const mkBudget = marketSetup();
    const b = mkBudget(async () => ({ dayUsd: 100, globalDayUsd: 100 }), {
      progress: async () => [prog('m2')],
    });
    expect(await b.reserve(reserve(60, 'm1'))).toMatchObject({
      ok: false,
      code: 'day_cap',
      capUsd: MARKET_FLOOR * 100,
    });
    expect(await b.reserve(reserve(5, 'm1'))).toMatchObject({ ok: true });
  });

  it('a mission absent from a crowded list gets the floor it would have as the n+1th, so shares still sum to at most 1', async () => {
    const mkBudget = marketSetup();
    const listed = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((id) => prog(id));
    const b = mkBudget(async () => ({ dayUsd: 100, globalDayUsd: 100 }), {
      progress: async () => listed,
    });
    // n+1 = 7: floor = min(0.1, 1 / 14).
    const out = await b.reserve(reserve(60, 'm1'));
    expect(out).toMatchObject({ ok: false, code: 'day_cap' });
    if (out.ok) return;
    expect(out.capUsd).toBeCloseTo(100 / 14, 6);
  });

  it('huge counts in progress() make reserve refuse or cap, never throw invalid_caps', async () => {
    const mkBudget = marketSetup();
    const b = mkBudget(async () => ({ dayUsd: 100, globalDayUsd: 100 }), {
      progress: async () => [
        prog('m1', { achievedVersions: 1e308, spentUsd: Number.NaN }),
        prog('m2'),
      ],
    });
    expect(await b.reserve(reserve(1000, 'm1'))).toMatchObject({ ok: false, code: 'day_cap' });
    expect(await b.reserve(reserve(1, 'm1'))).toMatchObject({ ok: true });
  });
});

describe('two processes racing for missions.maxUsdPerDay', () => {
  it('two store handles on one file never commit more than the global day ceiling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'budget-market-'));
    const file = `${dir}/missions.db`;
    const mk = (prefix: string) =>
      ledgerSetup({
        store: new SQLiteMissionStore(file, { now: () => T0 }),
        idPrefix: prefix,
        caps: { dayUsd: 100, globalDayUsd: 10 },
      });
    const a = mk('a-');
    const b = mk('b-');
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => [
        a.budget.reserve(reserve(3, 'm1')),
        b.budget.reserve(reserve(3, i % 2 === 0 ? 'm2' : 'm1')),
      ]).flat(),
    );
    const granted = results.filter((r) => r.ok).length;
    expect(granted).toBe(3); // floor(10 / 3)
    expect(a.store.spentToday(DAY)).toEqual({ spentUsd: 0, heldUsd: 9 });
    expect(b.store.spentToday(DAY).heldUsd).toBeLessThanOrEqual(10);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.code === 'global_day_cap')).toBe(
      true,
    );
    a.store.close();
    b.store.close();
  });
});

describe('a dead holder frees its hold', () => {
  const twoHandles = (alive: { v: boolean }) => {
    const dir = mkdtempSync(join(tmpdir(), 'budget-dead-'));
    const file = `${dir}/missions.db`;
    const a = ledgerSetup({
      store: new SQLiteMissionStore(file, { now: () => T0 }),
      idPrefix: 'a-',
      caps: { dayUsd: 100, globalDayUsd: 10 },
    });
    const b = ledgerSetup({
      store: new SQLiteMissionStore(file, { now: () => T0, isPidAlive: () => alive.v }),
      idPrefix: 'b-',
      caps: { dayUsd: 100, globalDayUsd: 10 },
    });
    return { a, b };
  };

  it('releaseDead frees a hold whose holder pid is gone, with an event; reserve then succeeds', async () => {
    const alive = { v: false };
    const { a, b } = twoHandles(alive);
    expect(await a.budget.reserve(reserve(10, 'm1'))).toMatchObject({ ok: true });
    expect(await b.budget.reserve(reserve(1, 'm2'))).toMatchObject({
      ok: false,
      code: 'global_day_cap',
    });
    const freed = b.budget.releaseDead('m1', 'system');
    expect(freed).toHaveLength(1);
    expect(freed[0]).toMatchObject({ state: 'released', missionId: 'm1' });
    expect(b.store.spentToday(DAY).heldUsd).toBe(0);
    expect(await b.budget.reserve(reserve(10, 'm2'))).toMatchObject({ ok: true });
  });

  it('a live holder keeps its hold', async () => {
    const { a, b } = twoHandles({ v: true });
    await a.budget.reserve(reserve(10, 'm1'));
    expect(b.budget.releaseDead('m1', 'system')).toEqual([]);
    expect(b.store.spentToday(DAY).heldUsd).toBe(10);
  });

  it('a hold with an in-doubt linked action is not freed even when its holder is dead', async () => {
    const { a, b } = twoHandles({ v: false });
    const r = await a.budget.reserve(reserve(10, 'm1'));
    if (!r.ok) throw new Error('x');
    a.store.appendEvent({
      id: 'e1',
      missionId: 'm1',
      traceId: 'trace-m1',
      kind: 'action',
      actor: 'system',
      payloadJson: '{}',
      redacted: false,
    });
    a.store.recordActionIntent({
      id: 'act1',
      missionId: 'm1',
      toolName: 'pay',
      actionClass: 'payment',
      target: 't',
      reversible: false,
      eventId: 'e1',
      reservationId: r.reservation.id,
    });
    expect(b.budget.releaseDead('m1', 'system')).toEqual([]);
    expect(b.store.spentToday(DAY).heldUsd).toBe(10);
  });

  it('reserve releases nothing: a dead holder hold keeps counting until releaseDead proves it unused', async () => {
    const { a, b } = twoHandles({ v: false });
    await a.budget.reserve(reserve(10, 'm1'));
    expect(await b.budget.reserve(reserve(10, 'm1'))).toMatchObject({
      ok: false,
      code: 'global_day_cap',
    });
    expect(b.store.spentToday(DAY).heldUsd).toBe(10);
  });

  it('a dead-holder goal hold (goalhold:*) stays counted in the day sum', async () => {
    const { a, b } = twoHandles({ v: false });
    const r = await a.budget.reserve({ ...reserve(10, 'm1'), id: 'goalhold:item1:abcd1234' });
    expect(r.ok).toBe(true);
    expect(b.budget.releaseDead('m1', 'system')).toEqual([]);
    expect(b.store.spentToday(DAY).heldUsd).toBe(10);
  });

  it('a dead-holder wake hold (wake:*, fired or not) stays counted', async () => {
    const { a, b } = twoHandles({ v: false });
    await a.budget.reserve({ ...reserve(4, 'm1'), id: 'wake:w1' });
    await a.budget.reserve({ ...reserve(4, 'm1'), id: 'wake:w2:1' });
    expect(b.budget.releaseDead('m1', 'system')).toEqual([]);
    expect(b.store.spentToday(DAY).heldUsd).toBe(8);
  });

  it('a dead-holder plain unlinked hold is released by releaseDead', async () => {
    const { a, b } = twoHandles({ v: false });
    await a.budget.reserve({ ...reserve(10, 'm1'), id: 'plain-1' });
    expect(b.budget.releaseDead('m1', 'system').map((r) => r.id)).toEqual(['plain-1']);
    expect(b.store.spentToday(DAY).heldUsd).toBe(0);
  });
});
