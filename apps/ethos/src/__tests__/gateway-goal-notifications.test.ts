import { DefaultHookRegistry } from '@ethosagent/core';
import { registerGoalNotifications } from '@ethosagent/goal-runner';
import type { GoalAwaitingHumanPayload } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { createGoalApprovalCards } from '../commands/gateway-approval';
import {
  cardAdapter,
  draftOf,
  goal,
  STRONG,
  spec,
  T2_CHECK,
} from './gateway-goal-approval-fixtures';

describe('goal_awaiting_human on a channel', () => {
  const fire = (hooks: DefaultHookRegistry, over: Partial<GoalAwaitingHumanPayload> = {}) =>
    hooks.fireVoid('goal_awaiting_human', {
      goalId: 'g_01',
      title: 'ship it',
      origin: 'slack:C1',
      personalityId: 'p',
      kind: 'approve_checks',
      reason: 'checks drafted',
      tier: 'T0',
      ...over,
    });

  it('posts a card for T0/T1 when the adapter can', async () => {
    const hooks = new DefaultHookRegistry();
    const send = vi.fn(async (_p: string, _c: string, _t: string) => {});
    const postApprovalCard = vi.fn(async () => true);
    registerGoalNotifications(hooks, send, { postApprovalCard });
    await fire(hooks, { tier: 'T1' });
    expect(postApprovalCard).toHaveBeenCalledWith({
      goalId: 'g_01',
      platform: 'slack',
      chatId: 'C1',
      tier: 'T1',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('T2 posts no buttons', async () => {
    const a = cardAdapter();
    const hooks = new DefaultHookRegistry();
    const send = vi.fn(async (_p: string, _c: string, _t: string) => {});
    const cards = createGoalApprovalCards({
      adapters: [a.adapter],
      store: {
        get: () => goal,
        latestDraft: () => draftOf(spec(STRONG, T2_CHECK)),
        getLock: () => null,
      },
      approversFor: () => new Set(['U1']),
    });
    registerGoalNotifications(hooks, send, cards);
    await fire(hooks, { tier: 'T2' });
    // Even if a caller's tier were wrong, the card factory reads the tier from the draft itself.
    await fire(hooks, { tier: 'T0' });
    expect(a.postApprovalCard).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
    const text = String(send.mock.calls[0]?.[2]);
    expect(text).toContain('/goals/g_01');
    expect(text).toContain('ethos goals checks g_01');
    expect(text).toContain('ethos goals approve g_01 --rev N --sha <sha8>');
  });

  it('T1: the runner never asks for a card on T2 (stub cards, factory not involved)', async () => {
    const hooks = new DefaultHookRegistry();
    const send = vi.fn(async (_p: string, _c: string, _t: string) => {});
    const postApprovalCard = vi.fn(async () => true);
    registerGoalNotifications(hooks, send, { postApprovalCard });
    await fire(hooks, { tier: 'T2' });
    expect(postApprovalCard).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('T4: only an approve_checks wait gets a card', async () => {
    const hooks = new DefaultHookRegistry();
    const send = vi.fn(async (_p: string, _c: string, _t: string) => {});
    const postApprovalCard = vi.fn(async () => true);
    registerGoalNotifications(hooks, send, { postApprovalCard });
    await fire(hooks, { kind: 'review', tier: 'T0' });
    expect(postApprovalCard).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a card post that throws is logged, then the text goes out', async () => {
    const hooks = new DefaultHookRegistry();
    const send = vi.fn(async (_p: string, _c: string, _t: string) => {});
    const error = vi.fn();
    const logger = {
      error,
      debug() {},
      info() {},
      warn() {},
      child() {
        return logger;
      },
    };
    registerGoalNotifications(
      hooks,
      send,
      {
        postApprovalCard: async (): Promise<boolean> => {
          throw new Error('boom');
        },
      },
      logger,
    );
    await fire(hooks);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('approval card'), expect.anything());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('I3: a weak spec gets text, never a card, with the warning and the --ack-weak command', async () => {
    const a = cardAdapter();
    const hooks = new DefaultHookRegistry();
    const send = vi.fn(async (_p: string, _c: string, _t: string) => {});
    const weak = draftOf(spec({ ...STRONG, id: 'w1', stdout: undefined }));
    const cards = createGoalApprovalCards({
      adapters: [a.adapter],
      store: { get: () => goal, latestDraft: () => weak, getLock: () => null },
      approversFor: () => new Set(['U1']),
    });
    registerGoalNotifications(hooks, send, cards);
    await fire(hooks);
    expect(a.postApprovalCard).not.toHaveBeenCalled();
    const text = String(send.mock.calls[0]?.[2]);
    expect(text).toContain('no strong check');
    expect(text).toContain(
      `ethos goals approve g_01 --rev 2 --sha ${weak.draftSha256.slice(0, 8)} --ack-weak`,
    );
  });

  it('I3f: a strong draft whose card cannot post gets plain text with no weak warning or --ack-weak', async () => {
    const hooks = new DefaultHookRegistry();
    const send = vi.fn(async (_p: string, _c: string, _t: string) => {});
    const strong = draftOf(spec(STRONG));
    const cards = createGoalApprovalCards({
      adapters: [],
      store: { get: () => goal, latestDraft: () => strong, getLock: () => null },
      approversFor: () => new Set(['U1']),
    });
    registerGoalNotifications(hooks, send, cards);
    await fire(hooks);
    const text = String(send.mock.calls[0]?.[2]);
    expect(text).not.toContain('no strong check');
    expect(text).not.toContain('--ack-weak');
  });

  it('a weak-spec text shows only the --ack-weak approve command, not the placeholder one', async () => {
    const hooks = new DefaultHookRegistry();
    const send = vi.fn(async (_p: string, _c: string, _t: string) => {});
    const weak = draftOf(spec({ ...STRONG, id: 'w1', stdout: undefined }));
    const cards = createGoalApprovalCards({
      adapters: [],
      store: { get: () => goal, latestDraft: () => weak, getLock: () => null },
      approversFor: () => new Set(['U1']),
    });
    registerGoalNotifications(hooks, send, cards);
    await fire(hooks);
    const text = String(send.mock.calls[0]?.[2]);
    expect(text).not.toContain('--rev N');
    expect(text.match(/ethos goals approve/g)).toHaveLength(1);
    expect(text).toContain('--ack-weak');
  });

  it('a fallbackNote that throws is logged and the plain text still goes out', async () => {
    const hooks = new DefaultHookRegistry();
    const send = vi.fn(async (_p: string, _c: string, _t: string) => {});
    const error = vi.fn();
    const logger = {
      error,
      debug() {},
      info() {},
      warn() {},
      child() {
        return logger;
      },
    };
    registerGoalNotifications(
      hooks,
      send,
      {
        postApprovalCard: async () => false,
        fallbackNote: () => {
          throw new Error('store down');
        },
      },
      logger,
    );
    await fire(hooks);
    expect(send).toHaveBeenCalledTimes(1);
    expect(String(send.mock.calls[0]?.[2])).toContain('Goal waiting for approval');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('note'), expect.anything());
  });

  it('A4: no configured approver means text, no card', async () => {
    const a = cardAdapter();
    const cards = createGoalApprovalCards({
      adapters: [a.adapter],
      store: { get: () => goal, latestDraft: () => draftOf(spec(STRONG)), getLock: () => null },
      approversFor: () => new Set(),
    });
    expect(
      await cards.postApprovalCard({ goalId: 'g_01', platform: 'slack', chatId: 'C1', tier: 'T0' }),
    ).toBe(false);
    expect(a.postApprovalCard).not.toHaveBeenCalled();
  });

  it('X4: an adapter {error} result is not a posted card', async () => {
    const a = cardAdapter();
    a.postApprovalCard.mockResolvedValueOnce({ error: 'channel_not_found' } as never);
    const cards = createGoalApprovalCards({
      adapters: [a.adapter],
      store: { get: () => goal, latestDraft: () => draftOf(spec(STRONG)), getLock: () => null },
      approversFor: () => new Set(['U1']),
    });
    expect(
      await cards.postApprovalCard({ goalId: 'g_01', platform: 'slack', chatId: 'C1', tier: 'T0' }),
    ).toBe(false);
  });

  it('T5: with two bots on one platform the card leaves through the factory botKey', async () => {
    const a = cardAdapter('bot-a');
    const b = cardAdapter('bot-b');
    const cards = createGoalApprovalCards({
      adapters: [a.adapter, b.adapter],
      botKey: 'bot-b',
      store: { get: () => goal, latestDraft: () => draftOf(spec(STRONG)), getLock: () => null },
      approversFor: () => new Set(['U1']),
    });
    expect(
      await cards.postApprovalCard({ goalId: 'g_01', platform: 'slack', chatId: 'C1', tier: 'T0' }),
    ).toBe(true);
    expect(a.postApprovalCard).not.toHaveBeenCalled();
    expect(b.postApprovalCard).toHaveBeenCalledTimes(1);
  });

  it('falls back to text with no card port, no adapter, or a failed post', async () => {
    for (const cards of [
      undefined,
      { postApprovalCard: async () => false },
      {
        postApprovalCard: async (): Promise<boolean> => {
          throw new Error('boom');
        },
      },
    ]) {
      const hooks = new DefaultHookRegistry();
      const send = vi.fn(async (_p: string, _c: string, _t: string) => {});
      registerGoalNotifications(hooks, send, cards);
      await fire(hooks);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
});
