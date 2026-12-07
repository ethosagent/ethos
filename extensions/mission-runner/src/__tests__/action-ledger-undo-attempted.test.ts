import { describe, expect, it } from 'vitest';
import type { UndoResult } from '../act/action-ledger';
import { input, ledgerSetup, T0 } from './ledger-fixtures';

// Review round 2, fix 4: a refused undo that ran nothing must not poison the deploy row
// (`undo_failed` is final), and `undoSince` skips a deploy that was already rolled back.
// Enforcers: `MissionActionLedger.undo` (`attempted: false` skips `markUndone`) and `undoSince`.

const guardOk = async () => ({ ok: true as const });
const deployInput = (key: string) =>
  input({
    toolName: 'deploy',
    class: 'deploy',
    target: 'deploy:local:3000:c.yml',
    undoRecipe: { kind: 'local' },
    idempotencyKey: key,
  });

async function ranId(r: Promise<{ status: string; action: { id: string } }>): Promise<string> {
  const x = await r;
  if (x.status !== 'ran') throw new Error('expected ran');
  return x.action.id;
}

describe('undo with an `attempted: false` refusal', () => {
  it('a refused stale undo does not mark the deploy undo_failed; the undo row is failed and the deploy is still undoable', async () => {
    let answer: UndoResult = { ok: false, error: 'not_latest_deploy', attempted: false };
    const { ledger, lstore } = ledgerSetup({
      guard: guardOk,
      undoPorts: { deploy: async () => answer },
    });
    const id = await ranId(ledger.run(deployInput('d1'), async () => ({})));

    expect(await ledger.undo(id, 'cli')).toEqual({ ok: false, code: 'undo_failed' });
    const rows = lstore.listActions('m1');
    expect(rows[0]).toMatchObject({ id, state: 'done' });
    expect(rows[1]).toMatchObject({ actionClass: 'undo', parentActionId: id, state: 'failed' });
    expect(JSON.parse(rows[1]?.resultJson ?? '{}')).toMatchObject({
      error: 'not_latest_deploy',
      ran: false,
    });

    // a transient pre-effect failure leaves the deploy done and still rollback-able: retry works
    answer = { ok: true };
    expect(await ledger.undo(id, 'cli')).toMatchObject({ ok: true, original: { state: 'undone' } });
  });

  it('a failure with no `attempted` still marks the original undo_failed (the default is attempted)', async () => {
    const { ledger, lstore } = ledgerSetup({
      guard: guardOk,
      undoPorts: { deploy: async () => ({ ok: false, error: 'docker_up_failed' }) },
    });
    const id = await ranId(ledger.run(deployInput('d1'), async () => ({})));
    expect(await ledger.undo(id, 'cli')).toEqual({ ok: false, code: 'undo_failed' });
    expect(lstore.listActions('m1')[0]).toMatchObject({ id, state: 'undo_failed' });
  });
});

describe('undoSince over a deploy that a rollback already reversed', () => {
  it('skips it and continues with the older actions', async () => {
    let deployUndos = 0;
    const { ledger, lstore } = ledgerSetup({
      guard: guardOk,
      undoPorts: {
        pr_open: async () => ({ ok: true }),
        deploy: async () => {
          deployUndos++;
          return { ok: true };
        },
      },
    });
    const pr = await ranId(ledger.run(input({ idempotencyKey: 'p1' }), async () => ({})));
    const deploy = await ranId(ledger.run(deployInput('d1'), async () => ({})));
    // the canary rolled the deploy back: a done `rollback` row whose parent is the deploy
    const rollback = await ranId(
      ledger.run(
        input({
          toolName: 'rollback',
          class: 'rollback',
          target: 'deploy:local:3000:c.yml',
          reversible: false,
          undoRecipe: undefined,
          parentActionId: deploy,
          idempotencyKey: 'r1',
        }),
        async () => ({}),
      ),
    );

    const out = await ledger.undoSince('m1', new Date(T0).toISOString(), 'cli');
    expect(out).toEqual({ undone: [pr], skipped: [rollback, deploy] });
    expect(deployUndos).toBe(0);
    const state = (id: string) => lstore.listActions('m1').find((a) => a.id === id)?.state;
    expect([state(pr), state(deploy)]).toEqual(['undone', 'done']);
  });
});
