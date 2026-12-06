import { describe, expect, it } from 'vitest';
import { actionEvents, input, ledgerSetup } from './ledger-fixtures';

describe('MissionActionLedger.record / settle', () => {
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
    expect(JSON.parse(done?.payloadJson ?? '{}')).toMatchObject({ phase: 'done' });
    expect(store.getAction('act1')?.eventId).toBe(intent?.id);
  });

  it('settles failed when the effect reports failure', async () => {
    const { ledger, store } = ledgerSetup();
    await ledger.run(input(), async () => ({ state: 'failed', result: { error: 'boom' } }));
    expect(store.getAction('act1')?.state).toBe('failed');
    expect(JSON.parse(actionEvents(store)[1]?.payloadJson ?? '{}').phase).toBe('failed');
  });

  it('intent and its event commit together: a throw after the event aborts both', async () => {
    const { ledger, store, lstore } = ledgerSetup();
    // Force the second write (the intent row) to throw after the event was appended.
    const bad = ledgerSetup({ store });
    await bad.ledger.record(input({ idempotencyKey: 'dup' }));
    const before = actionEvents(store).length;
    // A different key but a reused action id makes recordActionIntent throw after audit.append.
    const { MissionActionLedger } = await import('../act/action-ledger');
    const clash = new MissionActionLedger({ store: lstore, audit: bad.audit, newId: () => 'act1' });
    await expect(clash.record(input({ idempotencyKey: 'other' }))).rejects.toThrow();
    expect(actionEvents(store)).toHaveLength(before);
    expect(ledger).toBeDefined();
  });

  it('a duplicate key returns the existing row: done = skip, young intent = in_flight, failed = failed', async () => {
    const { ledger, clock } = ledgerSetup();
    const first = await ledger.record(input());
    expect(first.status).toBe('recorded');
    clock.t += 1000;
    expect((await ledger.record(input())).status).toBe('in_flight');
    ledger.settle('act1', { state: 'done', actor: 'mission:m1' });
    expect((await ledger.record(input())).status).toBe('skip');
    const f = await ledger.record(input({ idempotencyKey: 'k2' }));
    if (f.status !== 'recorded') throw new Error('expected recorded');
    ledger.settle(f.action.id, { state: 'failed', actor: 'mission:m1' });
    expect((await ledger.record(input({ idempotencyKey: 'k2' }))).status).toBe('failed');
  });

  it('refuses a reversible action without a recipe', async () => {
    const { ledger } = ledgerSetup();
    await expect(ledger.record(input({ undoRecipe: undefined }))).rejects.toThrow(
      'undo_recipe_required',
    );
  });

  it('redacts secrets in a stored result and settle is once-only', async () => {
    const { ledger, store } = ledgerSetup();
    await ledger.record(input());
    const s = ledger.settle('act1', {
      state: 'done',
      actor: 'mission:m1',
      result: { token: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' },
    });
    expect(s?.resultJson).not.toContain('abcdefghijklmnop');
    const eventsBefore = actionEvents(store).length;
    expect(ledger.settle('act1', { state: 'failed', actor: 'mission:m1' })).toBeNull();
    expect(actionEvents(store)).toHaveLength(eventsBefore);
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

  it('runs the recipe as a new undo action with parent_action_id and marks the original undone', async () => {
    const calls: unknown[] = [];
    const { ledger, store } = ledgerSetup({
      guard: guardOk,
      undoPorts: { pr_open: async (recipe) => (calls.push(recipe), { ok: true }) },
    });
    const id = await done(ledger, 'k1', 'o/r#1');
    const r = await ledger.undo(id, 'cli');
    expect(r).toMatchObject({
      ok: true,
      undo: { actionClass: 'undo', parentActionId: id, state: 'done' },
    });
    expect(calls).toEqual([{ closePr: 1 }]);
    expect(store.getAction(id)?.state).toBe('undone');
    expect((await ledger.undo(id, 'cli')).ok).toBe(false);
  });

  it('a failing recipe settles the undo failed and the original undo_failed', async () => {
    const { ledger, store } = ledgerSetup({
      guard: guardOk,
      undoPorts: { pr_open: async () => ({ ok: false, error: 'closed already' }) },
    });
    const id = await done(ledger, 'k1', 'o/r#1');
    expect(await ledger.undo(id, 'cli')).toEqual({ ok: false, code: 'undo_failed' });
    expect(store.getAction(id)?.state).toBe('undo_failed');
    expect(store.findActionByKey(`undo:${id}`)?.state).toBe('failed');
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
});
