import { describe, expect, it } from 'vitest';
import { actionEvents, DAY, fyis, input, ledgerSetup } from './ledger-fixtures';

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
const phases = (store: ReturnType<typeof ledgerSetup>['store']) =>
  actionEvents(store).map((e) => JSON.parse(e.payloadJson).phase);

describe('MissionActionLedger.record / settle / run', () => {
  it('writes the intent row and its event before the effect runs (fake tool sees the row)', async () => {
    const { ledger, store } = ledgerSetup();
    let seen: unknown;
    const r = await ledger.run(input(), async (a) => {
      seen = store.getAction(a.id);
      expect(actionEvents(store)).toHaveLength(1);
      return { result: { pr: 7 }, costUsd: 0.2 };
    });
    expect(seen).toMatchObject({ state: 'intent', actionClass: 'pr_open' });
    expect(r.status).toBe('ran');
    expect(store.getAction('act1')).toMatchObject({
      state: 'done',
      costUsd: 0.2,
      resultJson: '{"pr":7}',
    });
    const [intent, done] = actionEvents(store);
    expect(JSON.parse(intent?.payloadJson ?? '{}')).toMatchObject({
      phase: 'intent',
      actionId: 'act1',
    });
    expect(done).toMatchObject({ parentId: intent?.id });
    expect(store.getAction('act1')?.eventId).toBe(intent?.id);
  });

  it('settles failed when the effect reports failure', async () => {
    const { ledger, store } = ledgerSetup();
    await ledger.run(input(), async () => ({ state: 'failed', result: { error: 'boom' } }));
    expect(store.getAction('act1')?.state).toBe('failed');
    expect(phases(store)).toEqual(['intent', 'failed']);
  });

  it('intent and its event commit together: a throw after the event aborts both', async () => {
    const { ledger, store, lstore, audit } = ledgerSetup();
    await ledger.record(input({ idempotencyKey: 'dup' }));
    const before = actionEvents(store).length;
    const { MissionActionLedger } = await import('../act/action-ledger');
    const clash = new MissionActionLedger({ store: lstore, audit, newId: () => 'act1' });
    await expect(clash.record(input({ idempotencyKey: 'other' }))).rejects.toThrow();
    expect(actionEvents(store)).toHaveLength(before);
    expect(ledger).toBeDefined();
  });

  it('S2: a key hit must be the same mission, class and target', async () => {
    const { ledger } = ledgerSetup();
    await ledger.run(pay({ idempotencyKey: 'shared' }), async () => ({}));
    await expect(
      ledger.record(
        pay({
          idempotencyKey: 'shared',
          missionId: 'm2',
          actor: 'mission:m2',
          class: 'deploy',
          target: 'other',
        }),
      ),
    ).rejects.toThrow('idempotency_key_conflict');
    await expect(
      ledger.record(pay({ idempotencyKey: 'shared', target: 'elsewhere' })),
    ).rejects.toThrow('idempotency_key_conflict');
    expect((await ledger.record(pay({ idempotencyKey: 'shared' }))).status).toBe('skip');
  });

  it('a duplicate key returns the existing row: done = skip, young intent = in_flight, failed = failed, undone = undone', async () => {
    const { ledger, clock } = ledgerSetup({
      guard: async () => ({ ok: true }),
      undoPorts: { pr_open: async () => ({ ok: true }) },
    });
    expect((await ledger.record(input())).status).toBe('recorded');
    clock.t += 1000;
    expect((await ledger.record(input())).status).toBe('in_flight');
    ledger.settle('act1', { state: 'done', actor: 'mission:m1' });
    expect((await ledger.record(input())).status).toBe('skip');
    const f = await ledger.record(input({ idempotencyKey: 'k2' }));
    if (f.status !== 'recorded') throw new Error('expected recorded');
    ledger.settle(f.action.id, { state: 'failed', actor: 'mission:m1' });
    expect((await ledger.record(input({ idempotencyKey: 'k2' }))).status).toBe('failed');
    await ledger.undo('act1', 'cli');
    expect((await ledger.record(input())).status).toBe('undone');
  });

  it('refuses a reversible action without a recipe, and a negative or non-finite cost', async () => {
    const { ledger } = ledgerSetup();
    await expect(ledger.record(input({ undoRecipe: undefined }))).rejects.toThrow(
      'undo_recipe_required',
    );
    await ledger.record(input());
    expect(() => ledger.settle('act1', { state: 'done', actor: 'cli', costUsd: -1 })).toThrow(
      'invalid_cost',
    );
    expect(() =>
      ledger.settle('act1', { state: 'done', actor: 'cli', costUsd: Number.NaN }),
    ).toThrow('invalid_cost');
  });

  it('S6: refuses a secret in the target or the recipe before writing anything', async () => {
    const { ledger, store } = ledgerSetup();
    const secret = `ghp_${'a'.repeat(36)}`;
    await expect(ledger.record(input({ undoRecipe: { token: secret } }))).rejects.toThrow(
      'secret_in_action',
    );
    await expect(
      ledger.record(input({ target: `https://x:${secret}@github.com/o/r` })),
    ).rejects.toThrow('secret_in_action');
    expect(store.listActions('m1')).toEqual([]);
    expect(JSON.stringify(store.listEvents('m1'))).not.toContain(secret);
  });

  it('redacts secrets in a stored result and settle is once-only', async () => {
    const { ledger, store } = ledgerSetup();
    await ledger.record(input());
    const s = ledger.settle('act1', {
      state: 'done',
      actor: 'mission:m1',
      result: { token: `ghp_${'b'.repeat(36)}` },
    });
    expect(s?.resultJson).not.toContain('bbbbbbbb');
    const eventsBefore = actionEvents(store).length;
    expect(ledger.settle('act1', { state: 'failed', actor: 'mission:m1' })).toBeNull();
    expect(actionEvents(store)).toHaveLength(eventsBefore);
  });

  it('S5: an unserialisable result settles with {unserialisable:true} instead of throwing', async () => {
    const { ledger, store } = ledgerSetup();
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    const r = await ledger.run(input(), async () => ({ result: circ }));
    expect(r.status).toBe('ran');
    expect(JSON.parse(store.getAction('act1')?.resultJson ?? '{}')).toEqual({
      unserialisable: true,
    });
    const r2 = await ledger.run(input({ idempotencyKey: 'k2' }), async () => ({
      result: { n: 10n },
    }));
    expect(r2.status).toBe('ran');
    expect(JSON.parse(store.getAction('act2')?.resultJson ?? '{}')).toEqual({
      unserialisable: true,
    });
  });

  it('an effect that throws leaves the intent for reconcile and rethrows', async () => {
    const { ledger, store } = ledgerSetup();
    await expect(
      ledger.run(input(), async () => {
        throw new Error('network');
      }),
    ).rejects.toThrow('network');
    expect(store.getAction('act1')?.state).toBe('intent');
  });

  it('S1: run surfaces a lost settle as settle_lost and an fyi', async () => {
    const { ledger, store } = ledgerSetup();
    const r = await ledger.run(input(), async (a) => {
      ledger.settle(a.id, { state: 'failed', actor: 'system' }); // someone else settled it meanwhile
      return { costUsd: 42 };
    });
    expect(r.status).toBe('settle_lost');
    expect(store.getAction('act1')).toMatchObject({ state: 'failed', costUsd: 0 });
    expect(fyis(store, 'settle_lost')).toHaveLength(1);
  });
});

describe('MissionActionLedger linked budget holds', () => {
  const caps = { dayUsd: 10, globalDayUsd: 100 };
  it('done with an unknown cost spends the whole hold; done with a cost spends that; failed releases', async () => {
    const { ledger, budget, store } = ledgerSetup({ caps });
    const hold = async (usd: number) => {
      const r = await budget.reserve({ missionId: 'm1', actor: 'mission:m1', usd, ttlMs: 60_000 });
      if (!r.ok) throw new Error('x');
      return r.reservation.id;
    };
    const a = await hold(4);
    await ledger.run(pay({ idempotencyKey: 'a', reservationId: a }), async () => ({}));
    expect(store.getReservation(a)).toMatchObject({ state: 'spent', spentUsd: 4 });
    const b = await hold(4);
    await ledger.run(pay({ idempotencyKey: 'b', reservationId: b }), async () => ({
      costUsd: 1.5,
    }));
    expect(store.getReservation(b)).toMatchObject({ state: 'spent', spentUsd: 1.5 });
    const c = await hold(2);
    await ledger.run(pay({ idempotencyKey: 'c', reservationId: c }), async () => ({
      state: 'failed',
    }));
    expect(store.getReservation(c)?.state).toBe('released');
    expect(store.spentToday(DAY, 'm1')).toEqual({ spentUsd: 5.5, heldUsd: 0 });
  });

  it('recording with a hold needs a budget and a held reservation of the same mission', async () => {
    const { ledger, budget, lstore, audit } = ledgerSetup({ caps });
    const { MissionActionLedger } = await import('../act/action-ledger');
    const bare = new MissionActionLedger({ store: lstore, audit });
    await expect(bare.record(pay({ reservationId: 'x' }))).rejects.toThrow(
      'reservation_requires_budget',
    );
    await expect(ledger.record(pay({ reservationId: 'nope' }))).rejects.toThrow(
      'reservation_not_held',
    );
    expect(budget).toBeDefined();
  });
});

describe('MissionActionLedger.undo', () => {
  const guardOk = async () => ({ ok: true as const });
  const done = async (
    ledger: ReturnType<typeof ledgerSetup>['ledger'],
    key: string,
    target: string,
  ) => {
    const r = await ledger.run(input({ idempotencyKey: key, target }), async () => ({}));
    if (r.status !== 'ran') throw new Error('expected ran');
    return r.action.id;
  };

  it('runs the recipe as a new undo action with parent_action_id, marks the original undone and writes its event', async () => {
    const calls: unknown[] = [];
    const { ledger, store } = ledgerSetup({
      guard: guardOk,
      undoPorts: {
        pr_open: async (recipe) => {
          calls.push(recipe);
          return { ok: true };
        },
      },
    });
    const id = await done(ledger, 'k1', 'o/r#1');
    const r = await ledger.undo(id, 'cli');
    expect(r).toMatchObject({
      ok: true,
      undo: { actionClass: 'undo', parentActionId: id, state: 'done' },
    });
    expect(calls).toEqual([{ closePr: 1 }]);
    expect(store.getAction(id)?.state).toBe('undone');
    expect(phases(store)).toContain('undone');
    expect((await ledger.undo(id, 'cli')).ok).toBe(false);
  });

  it('undo is for owners: a mission, the reviewer or the system cannot revert an effect', async () => {
    const { ledger } = ledgerSetup({
      guard: guardOk,
      undoPorts: { pr_open: async () => ({ ok: true }) },
    });
    const id = await done(ledger, 'k-owner', 'o/r#2');
    for (const actor of ['mission:m1', 'mission:auto', 'reviewer', 'system'] as const) {
      expect(await ledger.undo(id, actor)).toEqual({ ok: false, code: 'owner_required' });
    }
  });

  it('a failing recipe settles the undo failed and the original undo_failed', async () => {
    const { ledger, store } = ledgerSetup({
      guard: guardOk,
      undoPorts: { pr_open: async () => ({ ok: false, error: 'closed already' }) },
    });
    const id = await done(ledger, 'k1', 'o/r#1');
    expect(await ledger.undo(id, 'cli')).toEqual({ ok: false, code: 'undo_failed' });
    expect(store.getAction(id)?.state).toBe('undo_failed');
    expect(store.findActionByKey(`undo:${id}:0`)?.state).toBe('failed');
    expect(phases(store)).toContain('undo_failed');
  });

  it('refuses irreversible, not-done, unknown, guarded and portless undos', async () => {
    const { ledger } = ledgerSetup({
      guard: async () => ({ ok: false, code: 'stale_charter' }),
      undoPorts: { pr_open: async () => ({ ok: true }) },
    });
    const irr = await ledger.run(
      input({ reversible: false, undoRecipe: undefined, idempotencyKey: 'i' }),
      async () => ({}),
    );
    if (irr.status !== 'ran') throw new Error('x');
    expect(await ledger.undo(irr.action.id, 'cli')).toEqual({ ok: false, code: 'not_reversible' });
    const pending = await ledger.record(input({ idempotencyKey: 'p' }));
    if (pending.status !== 'recorded') throw new Error('x');
    expect(await ledger.undo(pending.action.id, 'cli')).toEqual({ ok: false, code: 'not_done' });
    expect(await ledger.undo('nope', 'cli')).toEqual({ ok: false, code: 'not_found' });
    const ok = await done(ledger, 'g', 't');
    expect(await ledger.undo(ok, 'cli')).toEqual({ ok: false, code: 'guard:stale_charter' });
    const noPort = ledgerSetup({ guard: guardOk });
    const id = await done(noPort.ledger, 'g', 't');
    expect(await noPort.ledger.undo(id, 'cli')).toEqual({ ok: false, code: 'no_undo_port' });
  });

  it('re-checks the guard right before the recipe runs; the recipe does not run and a later undo is allowed', async () => {
    let calls = 0;
    let ran = 0;
    const { ledger, store } = ledgerSetup({
      guard: async () => (++calls === 2 ? { ok: false, code: 'charter_changed' } : { ok: true }),
      undoPorts: {
        pr_open: async () => {
          ran++;
          return { ok: true };
        },
      },
    });
    const id = await done(ledger, 'k1', 'o/r#1');
    expect(await ledger.undo(id, 'cli')).toEqual({ ok: false, code: 'guard:charter_changed' });
    expect(ran).toBe(0);
    expect(store.getAction(id)?.state).toBe('done');
    expect(store.findActionByKey(`undo:${id}:0`)?.state).toBe('failed');
    expect((await ledger.undo(id, 'cli')).ok).toBe(true);
    expect(ran).toBe(1);
  });

  it('undoSince goes newest first and stops at the first failure', async () => {
    const order: string[] = [];
    const { ledger, store, clock } = ledgerSetup({
      guard: guardOk,
      undoPorts: {
        pr_open: async (_r, a) => {
          order.push(a.target);
          return a.target === 'two' ? { ok: false, error: 'nope' } : { ok: true };
        },
      },
    });
    const since = new Date(clock.t).toISOString();
    for (const t of ['one', 'two', 'three']) {
      clock.t += 1000;
      await done(ledger, `k-${t}`, t);
    }
    const out = await ledger.undoSince('m1', since, 'cli');
    expect(order).toEqual(['three', 'two']);
    expect(out.undone).toEqual(['act3']);
    expect(out.stoppedAt).toEqual({ id: 'act2', code: 'undo_failed' });
    expect(store.getAction('act1')?.state).toBe('done');
  });

  it('S3: a second undoSince refuses a range that holds an undo_failed row instead of walking past it', async () => {
    const { ledger, store, clock } = ledgerSetup({
      guard: guardOk,
      undoPorts: {
        pr_open: async (_r, a) => (a.target === 'B' ? { ok: false, error: 'x' } : { ok: true }),
      },
    });
    const since = '2026-12-01T00:00:00.000Z';
    for (const t of ['A', 'B', 'C']) {
      await done(ledger, t, t);
      clock.t += 1000;
    }
    const first = await ledger.undoSince('m1', since, 'cli');
    expect(first).toMatchObject({ undone: ['act3'], stoppedAt: { id: 'act2' } });
    const second = await ledger.undoSince('m1', since, 'cli');
    expect(second.undone).toEqual([]);
    expect(second.refused).toMatchObject({ code: 'range_has_undo_failed', ids: ['act2'] });
    expect(store.getAction('act1')?.state).toBe('done');
  });

  it('S3: refuses a range with an open action, and compares a since without milliseconds correctly', async () => {
    const { ledger, store } = ledgerSetup({
      guard: guardOk,
      undoPorts: { pr_open: async () => ({ ok: true }) },
    });
    await done(ledger, 'a', 'a');
    await ledger.record(input({ idempotencyKey: 'open', target: 'open' }));
    const open = await ledger.undoSince('m1', '2026-12-01T10:00:00Z', 'cli');
    expect(open.refused).toMatchObject({ code: 'range_has_open_actions' });
    expect(store.getAction('act1')?.state).toBe('done');
    expect((await ledger.undoSince('m1', 'garbage', 'cli')).refused?.code).toBe('invalid_since');
    ledger.settle('act2', { state: 'failed', actor: 'cli' });
    // "10:00:00Z" (no ms) is the same instant as the row's "10:00:00.000Z": it is in range.
    expect((await ledger.undoSince('m1', '2026-12-01T10:00:00Z', 'cli')).undone).toEqual(['act1']);
  });
});
