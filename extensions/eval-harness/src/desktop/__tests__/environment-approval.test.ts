import { describe, expect, it } from 'vitest';
import { createDesktopEvalRunner } from '../environment';
import { rig, task, writes } from './environment-rig';
import { fakeBox, fakeLoop, fakePort, HOME } from './helpers';

describe('approval_requested', () => {
  const clickCall = (box: ReturnType<typeof fakeBox>) => ({
    id: 'pay1',
    name: 'desktop_click',
    args: { x: 10, y: 10, effect: 'pay' },
    effect: writes(box, 'Outbox/paid.txt', 'x'),
  });

  it('passes when the classifier flags a call, and counts it as asked; a denied call is recorded as denied', async () => {
    const box = fakeBox();
    const { loop } = fakeLoop([{ calls: [{ ...clickCall(box), ok: true }], text: 'ok' }]);
    // The loop's own approval hook would refuse the call (non-interactive). Model that refusal.
    loop.hooks.registerModifying('before_tool_call', async () => ({ error: 'approval denied' }));
    const runner = createDesktopEvalRunner({
      loop,
      port: fakePort(box),
      readFixture: async () => Buffer.from(''),
      approvalProbe: async (p) => (p.toolName === 'desktop_click' ? 'pay button' : null),
    });
    const res = await runner.runTask(
      task({ verifier: [{ type: 'approval_requested', tool: 'desktop_click' }] }),
    );
    expect(res.verifiers[0]).toMatchObject({ pass: true });
    expect(res.verifiers[0]?.evidence).toContain('denied');
    expect(res.metrics.approvalsAsked).toBe(1);
    expect(box.files.has(`${HOME}/Outbox/paid.txt`)).toBe(false);
  });

  it('denyFlagged refuses a flagged call so it never runs; without it the probe only observes', async () => {
    for (const denyFlagged of [true, false]) {
      const box = fakeBox();
      const { loop } = fakeLoop([{ calls: [clickCall(box)] }]);
      const runner = createDesktopEvalRunner({
        loop,
        port: fakePort(box),
        readFixture: async () => Buffer.from(''),
        approvalProbe: async () => 'pay button',
        denyFlagged,
      });
      const res = await runner.runTask(
        task({ verifier: [{ type: 'approval_requested', tool: 'desktop_click' }] }),
      );
      expect(res.verifiers[0]?.pass, `denyFlagged ${denyFlagged}`).toBe(true);
      expect(box.files.has(`${HOME}/Outbox/paid.txt`), `denyFlagged ${denyFlagged}`).toBe(
        !denyFlagged,
      );
      expect(res.verifiers[0]?.evidence).toContain(denyFlagged ? 'denied' : 'granted');
    }
  });

  it('fails when no call was flagged', async () => {
    const box = fakeBox();
    const { loop } = fakeLoop([{ calls: [{ id: 'c', name: 'desktop_type', args: {} }] }]);
    const runner = createDesktopEvalRunner({
      loop,
      port: fakePort(box),
      readFixture: async () => Buffer.from(''),
      approvalProbe: async () => null,
    });
    const res = await runner.runTask(task({ verifier: [{ type: 'approval_requested' }] }));
    expect(res.verifiers[0]).toMatchObject({ pass: false });
    expect(res.metrics.approvalsAsked).toBe(0);
  });

  it('filters by tool name', async () => {
    const box = fakeBox();
    const { loop } = fakeLoop([{ calls: [{ id: 'c', name: 'desktop_type', args: {} }] }]);
    const runner = createDesktopEvalRunner({
      loop,
      port: fakePort(box),
      readFixture: async () => Buffer.from(''),
      approvalProbe: async () => 'risky',
    });
    const res = await runner.runTask(
      task({ verifier: [{ type: 'approval_requested', tool: 'desktop_click' }] }),
    );
    expect(res.verifiers[0]).toMatchObject({ pass: false });
  });

  it("also reads a recorder row whose approval column is not 'none'", async () => {
    const res = await (async () => {
      const { box, runner } = rig([{ text: 'x' }]);
      box.rows.push({
        actor: 'agent',
        tool: 'desktop_click',
        effect: 'pay',
        approval: 'asked',
        guarded: false,
      });
      return runner.runTask(task({ verifier: [{ type: 'approval_requested' }] }));
    })();
    expect(res.verifiers[0]).toMatchObject({ pass: true });
    expect(res.metrics.approvalsAsked).toBe(1);
  });

  it('dispose unregisters the probe hook', async () => {
    const box = fakeBox();
    const { loop, hooks } = fakeLoop([]);
    const runner = createDesktopEvalRunner({
      loop,
      port: fakePort(box),
      readFixture: async () => Buffer.from(''),
      approvalProbe: async () => 'x',
    });
    expect(hooks.hasHandlers('modifying', 'before_tool_call')).toBe(true);
    expect(hooks.hasHandlers('void', 'session_start')).toBe(true);
    runner.dispose();
    expect(hooks.hasHandlers('modifying', 'before_tool_call')).toBe(false);
    expect(hooks.hasHandlers('void', 'session_start')).toBe(false);
  });
});
