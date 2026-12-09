// Task 2.3b: on a YOLO mission a personality deny rule and a smart-reviewer deny still refuse.
// Enforcers: `enforceBeforeToolCall` (packages/core/src/agent-loop/stages/per-call-enforcement.ts,
// deny rules checked before any hook) and `createDangerPredicate` (a reviewer deny returns before
// missionAsk). Neither path calls the decider, so no mission:auto row is written for them.
import { DefaultHookRegistry, enforceBeforeToolCall } from '@ethosagent/core';
import { describe, expect, it, vi } from 'vitest';
import { createDangerPredicate } from '../danger-predicate';
import { call, person, predicateOf, setup } from './yolo-fixtures';

function loopOf(denyRules: string[]) {
  const { decider, appended } = setup({ mode: 'yolo' });
  const answer = vi.fn(decider.answer);
  const predicate = predicateOf(decider, ['pr_open'], { missionAsk: answer });
  const hooks = new DefaultHookRegistry();
  hooks.registerModifying('before_tool_call', async (p) => {
    const reason = await predicate(p);
    return reason ? { error: reason } : {};
  });
  const run = (toolName: string, args: unknown) =>
    enforceBeforeToolCall(
      { hooks },
      {
        sessionId: 'goal:g1:1',
        toolCallId: 'tc',
        toolName,
        args,
        allowedPlugins: [],
        traceId: undefined,
        denyRules,
      },
    );
  return { run, answer, appended };
}

describe('YOLO mission: deny rules still bind', () => {
  it('YOLO mission: a deny rule still refuses, before the decider is asked', async () => {
    const { run, answer, appended } = loopOf(['acme/site']);
    const result = await run('pr_open', { repo: 'acme/site' });
    expect(result).toEqual({
      allowed: false,
      reason: 'denied by personality deny rule: acme/site',
    });
    expect(answer).not.toHaveBeenCalled();
    expect(appended).toEqual([]);
  });

  it('control: without the deny rule the same call is allowed and logged', async () => {
    const { run, answer, appended } = loopOf([]);
    expect((await run('pr_open', { repo: 'acme/site' })).allowed).toBe(true);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(appended).toHaveLength(1);
  });

  it('a smart reviewer deny still denies and the decider is not asked', async () => {
    const { decider, appended } = setup({ mode: 'yolo' });
    const answer = vi.fn(decider.answer);
    const predicate = createDangerPredicate({
      getPersonality: () => person('smart'),
      smartApprove: async () => ({ decision: 'deny', reason: 'looks wrong' }),
      missionAsk: answer,
    });
    expect(await predicate(call('write_file', { path: 'x' }))).toBe(
      'denied by reviewer: looks wrong',
    );
    expect(answer).not.toHaveBeenCalled();
    expect(appended).toEqual([]);
  });
});
