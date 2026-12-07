import { describe, expect, it } from 'vitest';
import type { ActionProbes } from '../act/action-ledger';
import { actionEvents, fyis, input, LEASE, ledgerSetup } from './ledger-fixtures';

const pay = (over: Record<string, unknown> = {}) =>
  input({
    toolName: 'pay',
    class: 'payment',
    target: 'acct',
    reversible: false,
    undoRecipe: undefined,
    idempotencyKey: 'k1',
    ...over,
  });
const HOUR = 60 * 60 * 1000;

describe('MissionActionLedger.reconcile', () => {
  it('crash between intent and settle: reconcile asks the target and settles done', async () => {
    const asked: string[] = [];
    const probes: ActionProbes = {
      pr_open: async (a) => {
        asked.push(a.target);
        return 'done';
      },
    };
    const { ledger, store, clock } = ledgerSetup({ probes });
    await ledger.record(input()); // the process dies here
    expect(await ledger.reconcile()).toEqual([]); // heartbeat younger than the lease and holder alive: untouched
    clock.t += LEASE + 1;
    expect(await ledger.reconcile()).toEqual([{ id: 'act1', outcome: 'done' }]);
    expect(asked).toEqual(['o/r#1']);
    expect(store.getAction('act1')).toMatchObject({ state: 'done' });
    expect(actionEvents(store).map((e) => JSON.parse(e.payloadJson).phase)).toEqual([
      'intent',
      'done',
    ]);
  });

  it('settles failed when the target says the effect never happened', async () => {
    const { ledger, store, clock } = ledgerSetup({ probes: { pr_open: async () => 'failed' } });
    await ledger.record(input());
    clock.t += LEASE + 1;
    await ledger.reconcile();
    expect(store.getAction('act1')?.state).toBe('failed');
  });

  it('B1: unknown x5 (spaced) settles UNRESOLVED, never failed, with an fyi; the key then answers unresolved', async () => {
    const { ledger, store, clock } = ledgerSetup({
      probes: {
        payment: async () => {
          throw new Error('api down');
        },
      },
    });
    await ledger.record(pay());
    clock.t += LEASE + 1;
    for (let i = 1; i <= 4; i++) {
      expect(await ledger.reconcile()).toEqual([{ id: 'act1', outcome: 'unknown' }]);
      expect(store.getAction('act1')).toMatchObject({ state: 'intent', reconcileAttempts: i });
      clock.t += 7 * HOUR; // past the largest backoff
    }
    expect(await ledger.reconcile()).toEqual([{ id: 'act1', outcome: 'unresolved' }]);
    expect(store.getAction('act1')).toMatchObject({ state: 'unresolved' });
    expect(JSON.parse(store.getAction('act1')?.resultJson ?? '{}')).toEqual({
      reason: 'reconcile_gave_up',
    });
    expect(fyis(store, 'reconcile_unresolved')).toHaveLength(1);
    expect(await ledger.reconcile()).toEqual([]);
    const again = await ledger.record(pay());
    expect(again.status).toBe('unresolved');
  });

  it('B1: attempts are spaced by an exponential backoff; a pass inside the gap does not count', async () => {
    const { ledger, store, clock } = ledgerSetup({ probes: { pr_open: async () => 'unknown' } });
    await ledger.record(input());
    clock.t += LEASE + 1;
    await ledger.reconcile(); // attempt 1
    expect(await ledger.reconcile()).toEqual([]); // same instant: not due
    clock.t += 59_000;
    expect(await ledger.reconcile()).toEqual([]); // 1 minute not yet elapsed
    clock.t += 2_000;
    await ledger.reconcile(); // attempt 2
    clock.t += 61_000;
    expect(await ledger.reconcile()).toEqual([]); // second gap is 2 minutes
    clock.t += 60_000;
    await ledger.reconcile(); // attempt 3
    expect(store.getAction('act1')?.reconcileAttempts).toBe(3);
  });

  it('B1 (probe G1): record() retries never count an attempt, so rapid retries cannot give up', async () => {
    const { ledger, store, clock } = ledgerSetup();
    await ledger
      .run(pay(), async () => {
        throw new Error('timeout after paying');
      })
      .catch(() => {});
    clock.t += LEASE + 1;
    const seen: string[] = [];
    for (let i = 0; i < 8; i++) seen.push((await ledger.record(pay())).status);
    expect(new Set(seen)).toEqual(new Set(['in_flight']));
    expect(store.getAction('act1')).toMatchObject({ state: 'intent', reconcileAttempts: 0 });
  });

  it('a class without a probe counts as unknown', async () => {
    const { ledger, store, clock } = ledgerSetup();
    await ledger.record(input());
    clock.t += LEASE + 1;
    await ledger.reconcile();
    expect(store.getAction('act1')?.reconcileAttempts).toBe(1);
  });

  it('record reconciles a stale same-key intent (one probe) before deciding', async () => {
    const { ledger, clock } = ledgerSetup({ probes: { pr_open: async () => 'done' } });
    await ledger.record(input());
    clock.t += LEASE + 1;
    const again = await ledger.record(input());
    expect(again.status).toBe('skip');
    expect(again.action.state).toBe('done');
  });

  it('a stale same-key intent the probe cannot resolve stays in_flight (refused)', async () => {
    const { ledger, clock } = ledgerSetup({ probes: { pr_open: async () => 'unknown' } });
    await ledger.record(input());
    clock.t += LEASE + 1;
    expect((await ledger.record(input())).status).toBe('in_flight');
  });

  it('S1 (probe 4): a live slow effect is never reconciled away by another caller or a reconcile pass', async () => {
    const { ledger, clock, store } = ledgerSetup({ probes: { payment: async () => 'failed' } });
    let during: string[] = [];
    const r = await ledger.run(pay(), async () => {
      clock.t += LEASE * 3; // the effect is slow
      during = [
        (await ledger.record(pay())).status,
        ...(await ledger.reconcile()).map((x) => x.outcome),
      ];
      return { costUsd: 42 };
    });
    expect(during).toEqual(['in_flight']);
    expect(r.status).toBe('ran');
    expect(store.getAction('act1')).toMatchObject({ state: 'done', costUsd: 42 });
  });

  it('S1: an intent recorded by a process that is gone is reconcilable at once, before the lease', async () => {
    const { tmpdir } = await import('node:os');
    const { mkdtempSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { SQLiteMissionStore } = await import('@ethosagent/mission-store');
    const file = join(mkdtempSync(join(tmpdir(), 'ledger-')), 'missions.db');
    const clock = { t: Date.parse('2026-12-01T10:00:00Z') };
    const writer = new SQLiteMissionStore(file, { now: () => clock.t });
    const a = ledgerSetup({ store: writer, idPrefix: 'a-' });
    await a.ledger.record(input()); // process A records the intent and "dies"
    // Process B (another store handle, so another holder token) sees A's pid as dead.
    const reader = new SQLiteMissionStore(file, { now: () => clock.t, isPidAlive: () => false });
    const b = ledgerSetup({
      store: reader,
      idPrefix: 'b-',
      probes: { pr_open: async () => 'done' },
    });
    expect(await b.ledger.reconcile()).toEqual([{ id: 'a-act1', outcome: 'done' }]);
    // While A's pid is alive and its heartbeat fresh, B leaves the intent alone.
    await a.ledger.record(input({ idempotencyKey: 'k2', target: 't2' }));
    const alive = new SQLiteMissionStore(file, { now: () => clock.t, isPidAlive: () => true });
    const c = ledgerSetup({
      store: alive,
      idPrefix: 'c-',
      probes: { pr_open: async () => 'done' },
    });
    expect(await c.ledger.reconcile()).toEqual([]);
  });

  it('a crashed undo that did happen closes its original', async () => {
    const { ledger, store, clock } = ledgerSetup({
      guard: async () => ({ ok: true }),
      undoPorts: {
        pr_open: async () => {
          throw new Error('crash');
        },
      },
      probes: { undo: async () => 'done' },
    });
    const r = await ledger.run(input(), async () => ({}));
    if (r.status !== 'ran') throw new Error('x');
    await ledger.record({
      missionId: 'm1',
      actor: 'cli',
      toolName: 'undo',
      class: 'undo',
      target: 'o/r#1',
      reversible: false,
      parentActionId: r.action.id,
      idempotencyKey: `undo:${r.action.id}:0`,
    });
    clock.t += LEASE + 1;
    await ledger.reconcile();
    expect(store.getAction(r.action.id)?.state).toBe('undone');
  });

  it('B2: reconcile done with an unknown cost spends the whole linked hold; failed releases it; unresolved keeps it counted', async () => {
    const caps = { dayUsd: 100, globalDayUsd: 1000 };
    const probes: ActionProbes = {
      payment: async (a) => (a.target === 'ok' ? 'done' : a.target === 'no' ? 'failed' : 'unknown'),
    };
    const { ledger, budget, store, clock } = ledgerSetup({
      probes,
      caps,
      ledger: { maxReconcileAttempts: 1 },
    });
    const hold = async (usd: number) => {
      const r = await budget.reserve({ missionId: 'm1', actor: 'mission:m1', usd, ttlMs: 1000 });
      if (!r.ok) throw new Error('x');
      return r.reservation.id;
    };
    const ids: Record<string, string> = {};
    for (const [t, usd] of [
      ['ok', 5],
      ['no', 3],
      ['maybe', 7],
    ] as const) {
      ids[t] = await hold(usd);
      await ledger.record(pay({ idempotencyKey: t, target: t, reservationId: ids[t] }));
    }
    clock.t += LEASE + 1; // every hold's ttl is long gone
    await ledger.reconcile();
    expect(store.getReservation(ids.ok ?? '')).toMatchObject({ state: 'spent', spentUsd: 5 });
    expect(store.getReservation(ids.no ?? '')?.state).toBe('released');
    expect(store.listActions('m1').find((a) => a.target === 'maybe')?.state).toBe('unresolved');
    expect(store.spentToday('2026-12-01', 'm1')).toEqual({ spentUsd: 5, heldUsd: 7 });
  });
});
