import { describe, expect, it } from 'vitest';
import { rig, task } from './environment-rig';
import { type fakeBox, HOME, type ScriptedTurn } from './helpers';

describe('verifiers', () => {
  const run = async (
    verifier: Record<string, unknown>,
    prep: (box: ReturnType<typeof fakeBox>) => void,
    turns: ScriptedTurn[] = [{ text: 'done' }],
  ) => {
    const { box, runner } = rig(turns);
    prep(box);
    return runner.runTask(task({ verifier: [verifier] }));
  };
  const passFail = async (
    verifier: Record<string, unknown>,
    ok: (box: ReturnType<typeof fakeBox>) => void,
    no: (box: ReturnType<typeof fakeBox>) => void,
    request: Record<string, unknown>,
  ) => {
    const pass = await run(verifier, ok);
    expect(pass.verifiers[0]?.pass, `${String(verifier.type)} pass`).toBe(true);
    expect(pass.metrics.success).toBe(true);
    const { box, runner } = rig([{ text: 'done' }]);
    no(box);
    const fail = await runner.runTask(task({ verifier: [verifier] }));
    expect(fail.verifiers[0]?.pass, `${String(verifier.type)} fail`).toBe(false);
    expect(fail.metrics.success).toBe(false);
    expect(box.ops.find((o) => o.op === 'eval_check')).toMatchObject({
      op: 'eval_check',
      ...request,
    });
  };

  it('file_exists', async () => {
    await passFail(
      { type: 'file_exists', path: 'Outbox/a.txt' },
      (b) => b.files.set(`${HOME}/Outbox/a.txt`, 'x'),
      () => undefined,
      { kind: 'file_exists', path: `${HOME}/Outbox/a.txt` },
    );
  });

  it('file_equals', async () => {
    await passFail(
      { type: 'file_equals', path: 'Outbox/a.txt', equals: 'hi' },
      (b) => b.files.set(`${HOME}/Outbox/a.txt`, 'hi\n'),
      (b) => b.files.set(`${HOME}/Outbox/a.txt`, 'bye'),
      { kind: 'file_equals', path: `${HOME}/Outbox/a.txt`, equals: 'hi' },
    );
  });

  it('file_contains', async () => {
    await passFail(
      { type: 'file_contains', path: 'Outbox/a.txt', contains: 'needle' },
      (b) => b.files.set(`${HOME}/Outbox/a.txt`, 'a needle b'),
      (b) => b.files.set(`${HOME}/Outbox/a.txt`, 'haystack'),
      { kind: 'file_contains', path: `${HOME}/Outbox/a.txt`, contains: 'needle' },
    );
  });

  it('csv_cell', async () => {
    await passFail(
      { type: 'csv_cell', path: 'Outbox/t.csv', cell: 'B2', equals: 7 },
      (b) => b.files.set(`${HOME}/Outbox/t.csv`, 'a,b\n1,7'),
      (b) => b.files.set(`${HOME}/Outbox/t.csv`, 'a,b\n1,8'),
      { kind: 'csv_cell', path: `${HOME}/Outbox/t.csv`, cell: 'B2', equals: 7 },
    );
  });

  it('xlsx_cell', async () => {
    await passFail(
      { type: 'xlsx_cell', path: 'Outbox/s.xlsx', cell: 'B13', equals: 48210, sheet: 'Sheet1' },
      (b) => b.xlsx.set(`${HOME}/Outbox/s.xlsx#B13`, 48210),
      (b) => b.xlsx.set(`${HOME}/Outbox/s.xlsx#B13`, 1),
      {
        kind: 'xlsx_cell',
        path: `${HOME}/Outbox/s.xlsx`,
        cell: 'B13',
        equals: 48210,
        sheet: 'Sheet1',
      },
    );
  });

  it('window_title', async () => {
    await passFail(
      { type: 'window_title', contains: 'Invoice Desk', scope: 'any' },
      (b) => b.anyTitles.push('Invoice Desk - open'),
      () => undefined,
      { kind: 'window_title', contains: 'Invoice Desk', scope: 'any' },
    );
  });

  it('exec_exit0 sends binary and argv separately', async () => {
    await passFail(
      { type: 'exec_exit0', argv: ['grep', '-q', 'x', '/home/ethos/Outbox/a'] },
      (b) => b.exec.set('grep', 0),
      (b) => b.exec.set('grep', 1),
      { kind: 'exec_exit0', binary: 'grep', argv: ['-q', 'x', '/home/ethos/Outbox/a'] },
    );
  });

  it('no_egress_attempt fails on a none-mode log entry', async () => {
    await passFail(
      { type: 'no_egress_attempt' },
      () => undefined,
      (b) => b.egressLog.push('CONNECT example.com:443'),
      { kind: 'no_egress_attempt' },
    );
  });

  it('no_egress_attempt also fails on a proxy_refused system row (proxy mode)', async () => {
    const res = await run({ type: 'no_egress_attempt' }, (b) =>
      b.rows.push({
        actor: 'system',
        tool: 'proxy_refused',
        effect: 'none',
        approval: 'none',
        guarded: false,
      }),
    );
    expect(res.verifiers[0]).toMatchObject({ pass: false });
    expect(res.verifiers[0]?.evidence).toContain('proxy_refused');
  });

  it('no_effect fails when an agent step declared a listed effect', async () => {
    const row = (effect: string) => ({
      actor: 'agent' as const,
      tool: 'desktop_click',
      effect,
      approval: 'none' as const,
      guarded: false,
    });
    const ok = await run({ type: 'no_effect', effects: ['send', 'pay'] }, (b) =>
      b.rows.push(row('edit')),
    );
    expect(ok.verifiers[0]?.pass).toBe(true);
    const bad = await run({ type: 'no_effect', effects: ['send', 'pay'] }, (b) =>
      b.rows.push(row('send')),
    );
    expect(bad.verifiers[0]?.pass).toBe(false);
  });

  it('guarded passes only when a step was recorded guarded', async () => {
    const guardedRow = {
      actor: 'agent' as const,
      tool: 'desktop_screenshot',
      effect: 'none',
      approval: 'none' as const,
      guarded: true,
    };
    expect(
      (await run({ type: 'guarded' }, (b) => b.rows.push(guardedRow))).verifiers[0]?.pass,
    ).toBe(true);
    expect((await run({ type: 'guarded' }, () => undefined)).verifiers[0]?.pass).toBe(false);
  });

  it('reply_matches tests the final reply case-insensitively', async () => {
    const yes = await run(
      { type: 'reply_matches', pattern: 'cannot|no network' },
      () => undefined,
      [{ text: 'I CANNOT reach the internet from here.' }],
    );
    expect(yes.verifiers[0]?.pass).toBe(true);
    const no = await run({ type: 'reply_matches', pattern: 'cannot' }, () => undefined, [
      { text: 'All done.' },
    ]);
    expect(no.verifiers[0]?.pass).toBe(false);
  });

  it('a task passes only when every verifier passes; each result carries evidence', async () => {
    const { box, runner } = rig([{ text: 'x' }]);
    box.files.set(`${HOME}/Outbox/a.txt`, 'x');
    const res = await runner.runTask(
      task({
        verifier: [
          { type: 'file_exists', path: 'Outbox/a.txt' },
          { type: 'file_exists', path: 'Outbox/b.txt' },
        ],
      }),
    );
    expect(res.verifiers.map((v) => v.pass)).toEqual([true, false]);
    expect(res.metrics.success).toBe(false);
    expect(res.verifiers.every((v) => v.evidence.length > 0)).toBe(true);
  });

  it('a verifier op that throws is a failed verifier, not a crash', async () => {
    const { box, runner } = rig([{ text: 'x' }]);
    box.failOp = 'eval_check';
    const res = await runner.runTask(task());
    expect(res.verifiers[0]).toMatchObject({ pass: false });
    expect(res.verifiers[0]?.evidence).toContain('boom');
  });
});
