// Plan 08 Task 4.2, "an approval that is denied leaves the screen unchanged". Runs without Docker:
// the real `enforceBeforeToolCall` (the fire site every tool call passes through) gates a fake
// desktop tool whose only side effect is a request on a recording channel, standing in for
// xdotool. The approval hook is the shape `createDangerPredicate` produces: it asks the
// classifier and refuses what the human denies. The wiring seam itself is pinned by
// packages/wiring/src/__tests__/danger-predicate.test.ts ("riskClassifiers seam").
import { DefaultHookRegistry, enforceBeforeToolCall } from '@ethosagent/core';
import { describe, expect, it } from 'vitest';
import type { DesktopChannel, DesktopOp } from '../host/types';
import { createDesktopRiskClassifier } from '../risk';

function setup(opts: { approve: boolean }) {
  const ops: DesktopOp[] = [];
  const channel: DesktopChannel = {
    async request<T>(op: DesktopOp): Promise<T> {
      ops.push(op);
      return {} as T;
    },
    async close() {},
  };
  const classify = createDesktopRiskClassifier({
    ocrAround: async () => 'Cancel   Send',
    activeWindowTitle: async () => 'Compose',
    isGuarded: () => false,
  });
  const hooks = new DefaultHookRegistry();
  const asked: string[] = [];
  hooks.registerModifying('before_tool_call', async (payload) => {
    const reason = await classify(payload);
    if (!reason) return {};
    asked.push(reason);
    return opts.approve ? {} : { error: `approval denied: ${reason}` };
  });
  const run = async (toolName: string, args: unknown) => {
    const decision = await enforceBeforeToolCall(
      { hooks },
      { sessionId: 's', toolCallId: 'c1', toolName, args, allowedPlugins: [], traceId: undefined },
    );
    if (decision.allowed && toolName === 'desktop_click') {
      const a = decision.effectiveArgs as { x: number; y: number };
      await channel.request({ op: 'pointer', action: 'click', x: a.x, y: a.y });
    }
    return decision;
  };
  return { run, ops, asked };
}

describe('denied desktop approval', () => {
  it('refuses a risky click and no op reaches the channel (so no xdotool run)', async () => {
    const { run, ops, asked } = setup({ approve: false });
    const decision = await run('desktop_click', { x: 200, y: 300, effect: 'edit' });
    expect(decision).toMatchObject({ allowed: false });
    expect(decision.allowed === false && decision.reason).toContain("reads 'Send'");
    expect(asked).toHaveLength(1);
    expect(ops).toEqual([]);
  });

  it('lets the same click through once approved', async () => {
    const { run, ops } = setup({ approve: true });
    expect((await run('desktop_click', { x: 200, y: 300, effect: 'edit' })).allowed).toBe(true);
    expect(ops).toEqual([{ op: 'pointer', action: 'click', x: 200, y: 300 }]);
  });
});
