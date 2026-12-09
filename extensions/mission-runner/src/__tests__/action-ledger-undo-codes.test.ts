import { describe, expect, it } from 'vitest';
import { input, ledgerSetup } from './ledger-fixtures';

// Task 3.4: the codes `MissionActionLedger.undo` refuses with, which the web maps to 409 reasons
// (`undoRefusal`, packages/wiring/src/mission-undo.ts).

describe('MissionActionLedger.undo codes', () => {
  const guardOk = async () => ({ ok: true as const });

  it('a second undo of the same action is already_undone, not not_done, and runs nothing', async () => {
    let calls = 0;
    const { ledger } = ledgerSetup({
      guard: guardOk,
      undoPorts: {
        pr_open: async () => {
          calls++;
          return { ok: true };
        },
      },
    });
    const r = await ledger.run(input({ idempotencyKey: 'k', target: 'o/r#1' }), async () => ({}));
    if (r.status !== 'ran') throw new Error('expected ran');
    const first = await ledger.undo(r.action.id, 'cli');
    expect(first).toMatchObject({
      ok: true,
      undo: { actionClass: 'undo', parentActionId: r.action.id, state: 'done' },
    });
    expect(await ledger.undo(r.action.id, 'web:admin')).toEqual({
      ok: false,
      code: 'already_undone',
    });
    expect(calls).toBe(1);
  });

  it('a bearer key id passed as via is recorded in the undo row (MSN-001)', async () => {
    const { ledger } = ledgerSetup({
      guard: guardOk,
      undoPorts: { pr_open: async () => ({ ok: true }) },
    });
    const r = await ledger.run(input({ idempotencyKey: 'v', target: 'o/r#2' }), async () => ({}));
    if (r.status !== 'ran') throw new Error('expected ran');
    const out = await ledger.undo(r.action.id, 'web:admin', { keyId: 'key-7' });
    if (!out.ok) throw new Error('expected ok');
    expect(JSON.parse(out.undo.resultJson ?? '{}')).toMatchObject({ via: { keyId: 'key-7' } });
  });

  it('an irreversible action is not_reversible', async () => {
    const { ledger } = ledgerSetup({ guard: guardOk });
    const r = await ledger.run(
      input({ reversible: false, undoRecipe: undefined, idempotencyKey: 'i' }),
      async () => ({}),
    );
    if (r.status !== 'ran') throw new Error('expected ran');
    expect(await ledger.undo(r.action.id, 'web:admin')).toEqual({
      ok: false,
      code: 'not_reversible',
    });
  });
});
