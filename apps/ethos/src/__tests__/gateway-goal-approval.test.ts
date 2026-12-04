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
function cardAdapter() {
  let click: ((e: ApprovalDecisionEvent) => void) | undefined;
  const postApprovalCard = vi.fn(async (_: unknown) => ({ messageTs: '111.222' }));
  const updateApprovalCard = vi.fn(async (_: unknown) => ({ ok: true as const, messageId: '1' }));
  const adapter = {
    id: 'slack:bot-a',
    botKey: 'bot-a',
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
  adapter: PlatformAdapter,
  goalReview?: {
    decideApproval: (
      e: ApprovalDecisionEvent & { platform: string },
    ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  },
) {
  const sendTo = vi.fn(async () => ({ ok: true }));
  const gateway = {
    onLaneStop: () => () => {},
    resolveApprovalRoute: () => undefined,
    sendTo,
  } as unknown as Gateway;
  const flow = wireApprovalFlow(gateway, [], [adapter], {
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
  return { flow, sendTo };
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
    const { sendTo } = flowWith(a.adapter);
    a.click(click());
    await settle();
    expect(approve).not.toHaveBeenCalled();
    expect(a.updateApprovalCard).not.toHaveBeenCalled();
    expect(sendTo).toHaveBeenCalledWith(
      'slack',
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
      toolName: 'goal checks',
      decision: 'allow',
      decidedBy: 'U1',
    });
  });

  it('deny records reject_checks and cancels unless note says run unverified', async () => {
    const decideApproval = vi.fn(async (_e: ApprovalDecisionEvent & { platform: string }) => ({
      ok: true as const,
    }));
    const a = cardAdapter();
    flowWith(a.adapter, { decideApproval });
    a.click(click({ decision: 'deny', note: 'run unverified' }));
    await settle();
    // The note travels untouched: `GoalReviewService.decideApproval` maps it to
    // `rejectDraft({ runUnverified })` (review-service.test.ts "deny note decides run unverified").
    expect(decideApproval).toHaveBeenCalledWith(
      expect.objectContaining({ note: 'run unverified' }),
    );
    expect(a.updateApprovalCard).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'deny' }),
    );
  });

  it('R5 unlisted user click is refused with the reason, card untouched; card text names who can approve', async () => {
    const decideApproval = vi.fn(async () => ({
      ok: false as const,
      reason: 'U9 is not a configured approver on slack',
    }));
    const a = cardAdapter();
    const { sendTo } = flowWith(a.adapter, { decideApproval });
    a.click(click({ decidedBy: 'U9' }));
    await settle();
    expect(a.updateApprovalCard).not.toHaveBeenCalled();
    expect(sendTo).toHaveBeenCalledWith(
      'slack',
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
        toolName: 'goal checks',
        reason: expect.stringMatching(/U1, U2/),
      }),
    );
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
