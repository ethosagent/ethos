// Task 2.6a, the predicate half of `mission-yolo-never-waits.test.ts`: through the REAL danger
// predicate, no refusal kind on a YOLO mission ever asks the owner (the question port is never
// touched), while the same call on a standard mission is refused with "the owner has been asked".
// Lives in wiring because it imports the real predicate; an extension may not.
import { DefaultHookRegistry, enforceBeforeToolCall } from '@ethosagent/core';
import { MISSION_ASKED_PREFIX } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { call, person, predicateOf, setup } from './yolo-fixtures';

function questionSpy() {
  return {
    ask: vi.fn(async () => ({ kind: 'asked' as const, questionId: 'q1', created: true })),
    takeApproval: vi.fn(() => false),
  };
}

describe('under YOLO no refusal kind asks the owner', () => {
  it('hardline, command substitution, deny rule, reviewer deny, grant, cap: the port is untouched', async () => {
    const questions = questionSpy();
    const { decider } = setup({ mode: 'yolo', level: 1, questions });

    const hard = predicateOf(decider, []);
    expect(await hard(call('terminal', { command: 'rm -rf /' }))).toEqual(expect.any(String));
    expect(await hard(call('terminal', { command: 'echo $(whoami)' }))).toEqual(expect.any(String));

    const reviewer = predicateOf(decider, ['pr_open'], {
      getPersonality: () => person('smart'),
      smartApprove: async () => ({ decision: 'deny', reason: 'looks wrong' }),
    });
    expect(await reviewer(call('pr_open', { repo: 'acme/site' }))).toMatch(/denied by reviewer/);

    const ask = predicateOf(decider, ['pr_open', 'spend_tool', 'pay']);
    expect(await ask(call('pr_open', { repo: 'other/x' }))).toMatch(/^out of mission grant/);
    expect(await ask(call('pay', { usd: 5 }))).toMatch(/^out of mission grant/);

    const hooks = new DefaultHookRegistry();
    hooks.registerModifying('before_tool_call', async (p) => {
      const reason = await ask(p);
      return reason ? { error: reason } : {};
    });
    const denied = await enforceBeforeToolCall(
      { hooks },
      {
        sessionId: 'goal:g1:1',
        toolCallId: 'tc',
        toolName: 'pr_open',
        args: { repo: 'acme/site' },
        allowedPlugins: [],
        traceId: undefined,
        denyRules: ['acme/site'],
      },
    );
    expect(denied.allowed).toBe(false);

    expect(questions.ask).not.toHaveBeenCalled();
    expect(questions.takeApproval).not.toHaveBeenCalled();
  });

  it('control: a flagged in-grant call on a STANDARD mission is refused as asked, once', async () => {
    const questions = questionSpy();
    const { decider } = setup({ mode: 'standard', level: 1, questions });
    const predicate = predicateOf(decider, ['terminal']);
    const reason = await predicate(call('terminal', { command: 'npm run build' }));
    expect(reason).toMatch(new RegExp(`^${MISSION_ASKED_PREFIX}`));
    expect(reason).not.toMatch(/^out of mission grant/);
    expect(questions.ask).toHaveBeenCalledTimes(1);
  });
});
