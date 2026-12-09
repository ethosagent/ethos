import { describe, expect, it } from 'vitest';
import type { RedoPort } from '../act/action-ledger';
import { input, ledgerSetup } from './ledger-fixtures';

// The owner's redo of an undone action (`MissionActionLedger.redo`): owner-only, only from `undone`,
// a NEW row (append-only history), and no tool can mint a redo row through `record`.

const guardOk = async () => ({ ok: true as const });
const RECIPE = { remote: '/srv/app.git', branch: 'main', from: '0'.repeat(40), to: 'b'.repeat(40) };

function port(over: Partial<RedoPort> = {}) {
  const calls = { check: 0, apply: 0 };
  const p: RedoPort = {
    check: async (recipe) => {
      calls.check++;
      return { ok: true, recipe };
    },
    apply: async () => {
      calls.apply++;
      return { ok: true, result: { merged: true } };
    },
    ...over,
  };
  return { p, calls };
}

async function undoneMerge(redo: RedoPort) {
  const s = ledgerSetup({
    guard: guardOk,
    undoPorts: { git_merge: async () => ({ ok: true }) },
    ledger: { redoPorts: { git_merge: redo } },
  });
  const r = await s.ledger.run(
    input({
      toolName: 'git_merge',
      class: 'git_merge',
      target: 'git:/srv/app.git',
      undoRecipe: RECIPE,
      idempotencyKey: 'merge-1',
    }),
    async () => ({}),
  );
  if (r.status !== 'ran') throw new Error('expected ran');
  const u = await s.ledger.undo(r.action.id, 'web:admin');
  if (!u.ok) throw new Error('expected undo');
  return { ...s, id: r.action.id, undoId: u.undo.id };
}

describe('MissionActionLedger.redo', () => {
  it('writes a new redo row that references the undone row; the undone row stays final', async () => {
    const { p, calls } = port();
    const s = await undoneMerge(p);
    const out = await s.ledger.redo(s.id, 'cli');
    if (!out.ok) throw new Error(`expected ok, got ${out.code}`);
    expect(out.redo).toMatchObject({
      actionClass: 'git_merge',
      toolName: 'redo',
      parentActionId: s.id,
      state: 'done',
      reversible: true,
    });
    expect(JSON.parse(out.redo.undoRecipeJson ?? '{}')).toEqual(RECIPE);
    expect(s.store.getAction(s.id)?.state).toBe('undone');
    expect(calls).toEqual({ check: 1, apply: 1 });
    // History is append-only: original, undo, redo.
    expect(s.store.listActions('m1').map((a) => a.toolName)).toEqual(['git_merge', 'undo', 'redo']);
    expect(await s.ledger.redo(s.id, 'cli')).toEqual({ ok: false, code: 'already_redone' });
  });

  it('refuses an agent actor before reading anything (owner_required)', async () => {
    const { p, calls } = port();
    const s = await undoneMerge(p);
    expect(await s.ledger.redo(s.id, 'mission:m1')).toEqual({ ok: false, code: 'owner_required' });
    expect(await s.ledger.redo(s.id, 'reviewer')).toEqual({ ok: false, code: 'owner_required' });
    expect(calls).toEqual({ check: 0, apply: 0 });
    expect(s.store.listActions('m1')).toHaveLength(2);
  });

  it('record refuses a caller-supplied redo row, so no tool can mint one', async () => {
    const { ledger } = ledgerSetup({ guard: guardOk });
    await expect(
      ledger.record(input({ toolName: 'redo', class: 'git_merge', undoRecipe: RECIPE })),
    ).rejects.toThrow(/redo_reserved/);
  });

  it("a refused check records nothing and passes the port's code through", async () => {
    const { p, calls } = port({ check: async () => ({ ok: false, code: 'not_fast_forward' }) });
    const s = await undoneMerge(p);
    expect(await s.ledger.redo(s.id, 'web:admin')).toEqual({
      ok: false,
      code: 'not_fast_forward',
    });
    expect(calls.apply).toBe(0);
    expect(s.store.listActions('m1')).toHaveLength(2);
  });

  it('only an undone row with a redo port: done is not_undone, an undo row is not_undone', async () => {
    const { p } = port();
    const s = await undoneMerge(p);
    expect(await s.ledger.redo(s.undoId, 'cli')).toEqual({ ok: false, code: 'not_undone' });
    const r = await s.ledger.run(input({ idempotencyKey: 'pr' }), async () => ({}));
    if (r.status !== 'ran') throw new Error('expected ran');
    expect(await s.ledger.redo(r.action.id, 'cli')).toEqual({ ok: false, code: 'not_undone' });
    expect(await s.ledger.redo('nope', 'cli')).toEqual({ ok: false, code: 'not_found' });
  });

  it('a failed apply settles the redo row failed and answers redo_failed; a later redo may try again', async () => {
    let fail = true;
    const { p } = port({
      apply: async () => (fail ? { ok: false, error: 'branch_moved' } : { ok: true }),
    });
    const s = await undoneMerge(p);
    expect(await s.ledger.redo(s.id, 'cli')).toEqual({ ok: false, code: 'redo_failed' });
    expect(s.store.listActions('m1').at(-1)).toMatchObject({ toolName: 'redo', state: 'failed' });
    fail = false;
    expect((await s.ledger.redo(s.id, 'cli')).ok).toBe(true);
  });

  it('the redo row can itself be undone, and then redone again', async () => {
    const { p } = port();
    const s = await undoneMerge(p);
    const first = await s.ledger.redo(s.id, 'cli');
    if (!first.ok) throw new Error('expected ok');
    expect((await s.ledger.undo(first.redo.id, 'cli')).ok).toBe(true);
    const again = await s.ledger.redo(first.redo.id, 'cli');
    expect(again).toMatchObject({ ok: true, redo: { parentActionId: first.redo.id } });
  });
});
