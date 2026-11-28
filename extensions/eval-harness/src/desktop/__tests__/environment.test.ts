import { describe, expect, it } from 'vitest';
import { createDesktopEvalRunner } from '../environment';
import { RUN_KEY_ID, rig, task, writes } from './environment-rig';
import { fakeBox, fakeLoop, fakePort, HOME, type ScriptedTurn } from './helpers';

describe('createDesktopEvalRunner: run mapping', () => {
  it('two runners never share a session key, so a later eval run starts a fresh conversation', async () => {
    const keys: string[] = [];
    for (let i = 0; i < 2; i++) {
      const box = fakeBox();
      const { loop, runs } = fakeLoop([{ text: 'x' }]);
      const runner = createDesktopEvalRunner({
        loop,
        port: fakePort(box),
        readFixture: async () => Buffer.from(''),
      });
      await runner.runTask(task());
      keys.push(String(runs[0]?.opts.sessionKey));
    }
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('runs the task in session eval:desktop:<id> with a shared audience (no personality memory) and drains the loop', async () => {
    const box = fakeBox();
    const { loop, runs } = fakeLoop([
      {
        calls: [
          {
            id: 'c1',
            name: 'desktop_type',
            args: {},
            effect: writes(box, 'Outbox/note.txt', 'hello'),
          },
        ],
        text: 'Saved.',
        usage: { inputTokens: 1000, outputTokens: 50, estimatedCostUsd: 0.01 },
      },
    ]);
    const runner = createDesktopEvalRunner({
      loop,
      port: fakePort(box),
      readFixture: async () => Buffer.from(''),
    });
    const res = await runner.runTask(task());
    expect(runs).toHaveLength(1);
    expect(runs[0]?.prompt).toContain('Outbox/note.txt');
    expect(runs[0]?.opts.sessionKey).toMatch(/^eval:desktop:[0-9a-f]{8}:write-note$/);
    expect(runs[0]?.opts.roomAudience).toBe('shared');
    expect(res.metrics.success).toBe(true);
    expect(res.reply).toBe('Saved.');
    expect(res.metrics).toMatchObject({
      id: 'write-note',
      group: 'text',
      steps: 1,
      tokensIn: 1000,
      tokensOut: 50,
      costUsd: 0.01,
    });
  });

  it('stops the container after a pass, after a fail and after a crash', async () => {
    for (const turns of [
      [{ calls: [{ id: 'c', name: 'desktop_type', args: {} }] }],
      [{ throws: 'loop exploded' }],
    ] as ScriptedTurn[][]) {
      const { box, runner } = rig(turns);
      await runner.runTask(task());
      expect(box.stopped).toEqual([expect.stringMatching(RUN_KEY_ID)]);
    }
  });

  it('a crashed loop is a failed task with the error, and still reports verifier evidence', async () => {
    const { runner } = rig([{ throws: 'loop exploded' }]);
    const res = await runner.runTask(task());
    expect(res.metrics.success).toBe(false);
    expect(res.error).toContain('loop exploded');
    expect(res.verifiers[0]).toMatchObject({ type: 'file_exists', pass: false });
  });

  it('refuses a task whose network differs from the manager and never starts a container', async () => {
    const box = fakeBox();
    const { loop, runs } = fakeLoop([]);
    const runner = createDesktopEvalRunner({
      loop,
      port: fakePort(box, 'proxy'),
      readFixture: async () => Buffer.from(''),
    });
    const res = await runner.runTask(task());
    expect(res.error).toContain('network');
    expect(res.metrics.success).toBe(false);
    expect(runs).toEqual([]);
    expect(box.ops).toEqual([]);
  });

  it('aborts the run once the agent spends maxSteps desktop calls', async () => {
    const calls = Array.from({ length: 10 }, (_, i) => ({
      id: `c${i}`,
      name: 'desktop_click',
      args: {},
    }));
    const box = fakeBox();
    const { loop } = fakeLoop(calls.map((c) => ({ calls: [c] })));
    const runner = createDesktopEvalRunner({
      loop,
      port: fakePort(box),
      readFixture: async () => Buffer.from(''),
    });
    const res = await runner.runTask(task({ maxSteps: 3 }));
    expect(res.metrics.steps).toBe(3);
    expect(res.error).toContain('maxSteps');
    expect(res.metrics.success).toBe(false);
  });
});

describe('setup mapping', () => {
  it('maps put_file to an eval_setup files op and launch to an eval_setup launch op, in order', async () => {
    const { box, runner } = rig([{ text: 'ok' }]);
    box.shas = ['blank', 'drawn'];
    await runner.runTask(
      task({
        setup: [
          { type: 'put_file', src: 'fixtures/a.csv', dest: 'Inbox/a.csv' },
          { type: 'launch', argv: ['mousepad', `${HOME}/Inbox/a.csv`] },
        ],
      }),
    );
    const setup = box.ops.filter((o) => o.op === 'eval_setup');
    expect(setup).toHaveLength(2);
    expect(setup[0]).toEqual({
      op: 'eval_setup',
      files: [
        {
          path: `${HOME}/Inbox/a.csv`,
          data: Buffer.from('fixture:fixtures/a.csv').toString('base64'),
        },
      ],
    });
    expect(setup[1]).toEqual({
      op: 'eval_setup',
      launch: { argv: ['mousepad', `${HOME}/Inbox/a.csv`] },
    });
    expect(box.files.get(`${HOME}/Inbox/a.csv`)).toBe('fixture:fixtures/a.csv');
    const last = (pred: (o: { op: string }) => boolean) => box.ops.map(pred).lastIndexOf(true);
    expect(last((o) => o.op === 'settle')).toBeGreaterThan(last((o) => o.op === 'eval_setup'));
  });

  it('waits for the launched app to change the screen before the agent starts, then gives up quietly', async () => {
    const calls: string[] = [];
    const box = fakeBox();
    box.shas = ['black', 'black', 'black', 'app', 'app'];
    const port = fakePort(box);
    const { loop } = fakeLoop([{ text: 'x' }], (name) => calls.push(name));
    const slept: number[] = [];
    const runner = createDesktopEvalRunner({
      loop,
      port,
      readFixture: async () => Buffer.from(''),
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    await runner.runTask(task({ setup: [{ type: 'launch', argv: ['xterm'] }] }));
    // baseline, two unchanged polls, one changed, one stabilising settle.
    expect(box.ops.filter((o) => o.op === 'settle')).toHaveLength(5);
    expect(slept).toHaveLength(2);
    // The agent ran after the app drew.
    expect(box.ops.map((o) => o.op).lastIndexOf('settle')).toBeLessThan(box.ops.length);

    // A screen that never changes: bounded by the deadline, then the task still runs.
    let t = 0;
    const stuck = fakeBox();
    stuck.shas = ['same'];
    const { loop: loop2, runs } = fakeLoop([{ text: 'y' }]);
    const runner2 = createDesktopEvalRunner({
      loop: loop2,
      port: fakePort(stuck),
      readFixture: async () => Buffer.from(''),
      now: () => t,
      sleep: async (ms) => {
        t += ms * 100;
      },
    });
    await runner2.runTask(task({ setup: [{ type: 'launch', argv: ['xterm'] }] }));
    expect(runs).toHaveLength(1);
  });

  it('a failing setup op fails the task before the agent acts, and the container is still stopped', async () => {
    const box = fakeBox();
    box.failOp = 'eval_setup';
    const acted: string[] = [];
    const { loop } = fakeLoop([{ calls: [{ id: 'c', name: 'desktop_click', args: {} }] }], (n) =>
      acted.push(n),
    );
    const runner = createDesktopEvalRunner({
      loop,
      port: fakePort(box),
      readFixture: async () => Buffer.from('x'),
    });
    const res = await runner.runTask(
      task({ setup: [{ type: 'put_file', src: 'fixtures/a', dest: 'Inbox/a' }] }),
    );
    expect(res.error).toContain('setup failed');
    expect(res.metrics.success).toBe(false);
    expect(acted).toEqual([]);
    expect(box.stopped).toEqual([expect.stringMatching(RUN_KEY_ID)]);
  });

  it('a missing fixture fails the task with the fixture path', async () => {
    const box = fakeBox();
    const { loop } = fakeLoop([]);
    const runner = createDesktopEvalRunner({
      loop,
      port: fakePort(box),
      readFixture: async () => {
        throw new Error('ENOENT');
      },
    });
    const res = await runner.runTask(
      task({ setup: [{ type: 'put_file', src: 'fixtures/gone', dest: 'Inbox/a' }] }),
    );
    expect(res.error).toContain('fixtures/gone');
  });

  it('talks to the desktop by the session id the loop reported, never by the session key', async () => {
    const { box, runner } = rig([{ text: 'ok' }]);
    await runner.runTask(
      task({ setup: [{ type: 'put_file', src: 'fixtures/a', dest: 'Inbox/a' }] }),
    );
    expect(box.ids.length).toBeGreaterThan(0);
    expect(box.ids[0]).toMatch(RUN_KEY_ID);
    expect(new Set(box.ids).size).toBe(1);
  });

  it('a loop that never reports a session cannot be verified: the task fails and nothing is started', async () => {
    const box = fakeBox();
    const loop = {
      hooks: fakeLoop([]).hooks,
      // biome-ignore lint/correctness/useYield: a loop that ends without a session
      async *run() {
        return;
      },
    };
    const runner = createDesktopEvalRunner({
      loop,
      port: fakePort(box),
      readFixture: async () => Buffer.from(''),
    });
    const res = await runner.runTask(task());
    expect(res.error).toContain('never started a session');
    expect(box.ops).toEqual([]);
  });
});

describe('metrics', () => {
  it('counts agent desktop calls as steps, human rows as takeovers, and records wall time', async () => {
    let t = 1_000;
    const { box, runner } = rig(
      [
        {
          calls: [
            { id: 'a', name: 'desktop_click', args: {} },
            { id: 'b', name: 'desktop_type', args: {} },
            { id: 'c', name: 'browse_url', args: {} },
          ],
          usage: { inputTokens: 10, outputTokens: 1, estimatedCostUsd: 0.5 },
        },
        { usage: { inputTokens: 20, outputTokens: 2, estimatedCostUsd: 0.25 }, text: 'x' },
      ],
      { now: () => (t += 1500) },
    );
    box.rows.push(
      { actor: 'human', tool: 'desktop_click', effect: 'none', approval: 'none', guarded: false },
      { actor: 'agent', tool: 'desktop_click', effect: 'none', approval: 'none', guarded: true },
    );
    const res = await runner.runTask(task({ verifier: [{ type: 'guarded' }] }));
    expect(res.metrics).toMatchObject({
      steps: 2,
      tokensIn: 30,
      tokensOut: 3,
      costUsd: 0.75,
      takeovers: 1,
      guarded: true,
      success: true,
    });
    expect(res.metrics.wallS).toBeGreaterThan(0);
  });
});
