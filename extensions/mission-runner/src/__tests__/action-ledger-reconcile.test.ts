import { describe, expect, it } from 'vitest';
import type { ActionProbes } from '../act/action-ledger';
import { actionEvents, input, ledgerSetup } from './ledger-fixtures';

const LEASE = 10 * 60 * 1000;

describe('MissionActionLedger.reconcile', () => {
  it('crash between intent and settle: reconcile asks the target and settles done', async () => {
    const asked: string[] = [];
    const probes: ActionProbes = { pr_open: async (a) => (asked.push(a.target), 'done') };
    const { ledger, store, clock } = ledgerSetup({ probes });
    await ledger.record(input()); // the process dies here
    expect(await ledger.reconcile()).toEqual([]); // younger than the lease: untouched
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

  it('unknown x5 settles failed with reconcile_gave_up and appends an fyi', async () => {
    const { ledger, store, clock } = ledgerSetup({
      probes: {
        pr_open: async () => {
          throw new Error('api down');
        },
      },
    });
    await ledger.record(input());
    clock.t += LEASE + 1;
    for (let i = 1; i <= 4; i++) {
      expect(await ledger.reconcile()).toEqual([{ id: 'act1', outcome: 'unknown' }]);
      expect(store.getAction('act1')).toMatchObject({ state: 'intent', reconcileAttempts: i });
    }
    expect(await ledger.reconcile()).toEqual([{ id: 'act1', outcome: 'gave_up' }]);
    expect(store.getAction('act1')).toMatchObject({ state: 'failed' });
    expect(JSON.parse(store.getAction('act1')?.resultJson ?? '{}')).toEqual({
      reason: 'reconcile_gave_up',
    });
    expect(store.listEvents('m1').filter((e) => e.kind === 'fyi')).toHaveLength(1);
    expect(await ledger.reconcile()).toEqual([]);
  });

  it('a class without a probe counts as unknown', async () => {
    const { ledger, store, clock } = ledgerSetup();
    await ledger.record(input());
    clock.t += LEASE + 1;
    await ledger.reconcile();
    expect(store.getAction('act1')?.reconcileAttempts).toBe(1);
  });

  it('record reconciles a stale same-key intent before deciding', async () => {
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
    // Simulate a process death after the undo intent: record it directly, never settle.
    await ledger.record({
      missionId: 'm1',
      actor: 'cli',
      toolName: 'undo',
      class: 'undo',
      target: 'o/r#1',
      reversible: false,
      parentActionId: r.action.id,
      idempotencyKey: `undo:${r.action.id}`,
    });
    clock.t += LEASE + 1;
    await ledger.reconcile();
    expect(store.getAction(r.action.id)?.state).toBe('undone');
  });
});
