// Channel approval cards for drafted goal checks (Task C4). A `goal-checks:` card id is routed by
// `wireApprovalFlow` (apps/ethos/src/commands/gateway-approval.ts) to `GoalReviewService.decideApproval`
// and never to the tool-approval `ApprovalCoordinator`; `createGoalApprovalCards` posts the card; and
// `registerGoalNotifications` (extensions/goal-runner) falls back to text for T2 and for any platform
// without a card. The approver and tier checks themselves are `GoalReviewService`'s, pinned by
// extensions/goal-verifier/src/__tests__/review-service.test.ts (R5).

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultHookRegistry, DefaultPersonalityRegistry } from '@ethosagent/core';
import type { Gateway } from '@ethosagent/gateway';
import { registerGoalNotifications } from '@ethosagent/goal-runner';
import type {
  ApprovalDecisionEvent,
  ExecutableCheck,
  Goal,
  GoalAwaitingHumanPayload,
  GoalCheckDraft,
  PlatformAdapter,
  VerifierSpec,
} from '@ethosagent/types';
import { canonicalJson, goalChecksCardId, sha256Hex } from '@ethosagent/wiring';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApprovalCoordinator } from '../approval-coordinator';
import { createGoalApprovalCards, wireApprovalFlow } from '../commands/gateway-approval';

let stateDir: string;
let previousStateDir: string | undefined;

beforeAll(async () => {
  // `wireApprovalFlow`'s audit sink opens the process-wide observability store lazily.
  stateDir = await mkdtemp(join(tmpdir(), 'ethos-gateway-goal-approval-'));
  previousStateDir = process.env.ETHOS_STATE_DIR;
  process.env.ETHOS_STATE_DIR = stateDir;
});

afterAll(async () => {
  if (previousStateDir === undefined) delete process.env.ETHOS_STATE_DIR;
  else process.env.ETHOS_STATE_DIR = previousStateDir;
  await rm(stateDir, { recursive: true, force: true });
});

afterEach(() => vi.restoreAllMocks());

const STRONG: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'prints ok',
  run: 'echo ok',
  stdout: { op: 'contains', value: 'ok' },
};
const T2_CHECK: ExecutableCheck = {
  id: 's1',
  kind: 'sql',
  description: 'row exists',
  driver: 'sqlite',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
  dsn: '${secrets:DB}',
  query: 'select 1',
  expect: { op: 'equals', value: '1' },
};
const spec = (...checks: ExecutableCheck[]): VerifierSpec => ({
  version: 1,
  checks,
  rubric: [],
  threshold: 0.8,
});
const draftOf = (s: VerifierSpec): GoalCheckDraft => ({
  goalId: 'g_01',
  rev: 2,
  spec: s,
  draftSha256: sha256Hex(canonicalJson(s)),
  draftedBy: 'agent',
  notes: null,
  createdAt: 1,
});
const goal = { id: 'g_01', title: 'ship it', status: 'awaiting_approval' } as unknown as Goal;

/** An approval-capable Slack adapter whose click handler the test can fire. */
function cardAdapter(botKey = 'bot-a') {
  let click: ((e: ApprovalDecisionEvent) => void) | undefined;
  const postApprovalCard = vi.fn(async (_: unknown) => ({ messageTs: '111.222' }));
  const updateApprovalCard = vi.fn(async (_: unknown) => ({ ok: true as const, messageId: '1' }));
  const adapter = {
    id: `slack:${botKey}`,
    botKey,
    postApprovalCard,
    updateApprovalCard,
    onApprovalDecision: (h: (e: ApprovalDecisionEvent) => void) => {
      click = h;
    },
  } as unknown as PlatformAdapter;
  return {
    adapter,
    postApprovalCard,
    updateApprovalCard,
    click: (e: ApprovalDecisionEvent) => click?.(e),
  };
}

function flowWith(
  adapter: PlatformAdapter | PlatformAdapter[],
  goalReview?: {
    decideApproval: (
      e: ApprovalDecisionEvent & { platform: string },
    ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  },
) {
  const sendTo = vi.fn(async () => ({ ok: true }));
  const sendVia = vi.fn(async (_botKey: string, _chatId: string, _text: string) => ({ ok: true }));
  const gateway = {
    onLaneStop: () => () => {},
    resolveApprovalRoute: () => undefined,
    sendTo,
    sendVia,
  } as unknown as Gateway;
  const flow = wireApprovalFlow(gateway, [], [adapter].flat(), {
    personalities: new DefaultPersonalityRegistry(),
    getProvider: async () => {
      throw new Error('no provider');
    },
    model: 'm',
    ownerFor: () => undefined,
    executionPostureFor: () => undefined,
    usageMeter: { meter: (p) => p },
    ...(goalReview ? { goalReview } : {}),
  });
  return { flow, sendTo, sendVia };
}

const CARD = goalChecksCardId('g_01', draftOf(spec(STRONG)));
const click = (over: Partial<ApprovalDecisionEvent> = {}): ApprovalDecisionEvent => ({
  approvalId: CARD,
  decision: 'allow',
  decidedBy: 'U1',
  channelId: 'C1',
  messageTs: '111.222',
  ...over,
});
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('goal-checks cards on the gateway approval flow', () => {
  it('goal-checks ids never reach the coordinator', async () => {
    const approve = vi.spyOn(ApprovalCoordinator.prototype, 'approve');
    const deny = vi.spyOn(ApprovalCoordinator.prototype, 'deny');
    const decideApproval = vi.fn(async () => ({ ok: true as const }));
    const a = cardAdapter();
    flowWith(a.adapter, { decideApproval });

    a.click(click());
    a.click(click({ decision: 'deny' }));
    await settle();
    expect(decideApproval).toHaveBeenCalledTimes(2);
    expect(approve).not.toHaveBeenCalled();
    expect(deny).not.toHaveBeenCalled();

    // A tool approval id still goes to the coordinator.
    a.click(click({ approvalId: 'tool-approval-1' }));
    expect(approve).toHaveBeenCalledTimes(1);
    expect(decideApproval).toHaveBeenCalledTimes(2);
  });

  it('without a review service a goal card click says so and never reaches the coordinator', async () => {
    const approve = vi.spyOn(ApprovalCoordinator.prototype, 'approve');
    const a = cardAdapter();
    const { sendVia } = flowWith(a.adapter);
    a.click(click());
    await settle();
    expect(approve).not.toHaveBeenCalled();
    expect(a.updateApprovalCard).not.toHaveBeenCalled();
    expect(sendVia).toHaveBeenCalledWith(
      'bot-a',
      'C1',
      expect.stringContaining('ethos goals checks'),
    );
  });

  it('allow from a listed approver locks and updates the card', async () => {
    const decideApproval = vi.fn(async (_e: ApprovalDecisionEvent & { platform: string }) => ({
      ok: true as const,
    }));
    const a = cardAdapter();
    flowWith(a.adapter, { decideApproval });
    a.click(click());
    await settle();
    expect(decideApproval).toHaveBeenCalledWith(
      expect.objectContaining({ approvalId: CARD, platform: 'slack', decidedBy: 'U1' }),
    );
    expect(a.updateApprovalCard).toHaveBeenCalledWith({
      chatId: 'C1',
      messageTs: '111.222',
      toolName: 'lock checks g_01',
      decision: 'allow',
      decidedBy: 'U1',
    });
  });

  it('deny reaches the service untouched (it always cancels, P18)', async () => {
    const decideApproval = vi.fn(async (_e: ApprovalDecisionEvent & { platform: string }) => ({
      ok: true as const,
    }));
    const a = cardAdapter();
    flowWith(a.adapter, { decideApproval });
    a.click(click({ decision: 'deny', note: 'run unverified' }));
    await settle();
    // `GoalReviewService.decideApproval` cancels whatever the note says
    // (review-service.test.ts "P18: a channel deny always cancels, whatever the note says").
    expect(decideApproval).toHaveBeenCalledWith(
      expect.objectContaining({ note: 'run unverified' }),
    );
    expect(a.updateApprovalCard).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'deny' }),
    );
  });

  it('R3: an id that only resembles the prefix goes to the coordinator', async () => {
    const approve = vi.spyOn(ApprovalCoordinator.prototype, 'approve');
    const decideApproval = vi.fn(async () => ({ ok: true as const }));
    const a = cardAdapter();
    flowWith(a.adapter, { decideApproval });
    a.click(click({ approvalId: 'goal-checksX:g_01:2:abcdef123456' }));
    expect(approve).toHaveBeenCalledTimes(1);
    expect(decideApproval).not.toHaveBeenCalled();
  });

  it('I2: the answer to a click leaves through the bot that received it', async () => {
    const decideApproval = vi.fn(async () => ({ ok: false as const, reason: 'stale' }));
    const a = cardAdapter('bot-a');
    const b = cardAdapter('bot-b');
    const { sendVia, sendTo } = flowWith([a.adapter, b.adapter], { decideApproval });
    b.click(click());
    await settle();
    expect(sendVia).toHaveBeenCalledWith('bot-b', 'C1', expect.stringContaining('stale'));
    expect(sendTo).not.toHaveBeenCalled();
  });

  it('R5 unlisted user click is refused with the reason, card untouched; card text names who can approve', async () => {
    const decideApproval = vi.fn(async () => ({
      ok: false as const,
      reason: 'U9 is not a configured approver on slack',
    }));
    const a = cardAdapter();
    const { sendVia } = flowWith(a.adapter, { decideApproval });
    a.click(click({ decidedBy: 'U9' }));
    await settle();
    expect(a.updateApprovalCard).not.toHaveBeenCalled();
    expect(sendVia).toHaveBeenCalledWith(
      'bot-a',
      'C1',
      expect.stringContaining('not a configured approver'),
    );

    const cards = createGoalApprovalCards({
      adapters: [a.adapter],
      store: { get: () => goal, latestDraft: () => draftOf(spec(STRONG)), getLock: () => null },
      approversFor: () => new Set(['U1', 'U2']),
    });
    const posted = await cards.postApprovalCard({
      goalId: 'g_01',
      platform: 'slack',
      chatId: 'C1',
      tier: 'T0',
    });
    expect(posted).toBe(true);
    expect(a.postApprovalCard).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalId: CARD,
        reason: expect.stringMatching(/Only the 2 configured approvers/),
        toolName: 'lock checks g_01',
      }),
    );
    const card = a.postApprovalCard.mock.calls[0]?.[0] as { reason: string };
    expect(card.reason).not.toMatch(/U1|U2/);
    expect(card.reason).toMatch(/Deny cancels the goal/);
  });
});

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
