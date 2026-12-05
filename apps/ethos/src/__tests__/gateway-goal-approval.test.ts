import type { ApprovalDecisionEvent } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalCoordinator } from '../approval-coordinator';
import { createGoalApprovalCards } from '../commands/gateway-approval';
import {
  CARD,
  cardAdapter,
  click,
  draftOf,
  flowWith,
  goal,
  STRONG,
  settle,
  spec,
} from './gateway-goal-approval-fixtures';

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

  it('a malformed goal-checks card id still reaches the review service and names no goal on the card', async () => {
    const decideApproval = vi.fn(async () => ({ ok: true as const }));
    const a = cardAdapter();
    flowWith(a.adapter, { decideApproval });
    a.click(click({ approvalId: 'goal-checks:garbage' }));
    await settle();
    expect(decideApproval).toHaveBeenCalledTimes(1);
    expect(a.updateApprovalCard).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'lock checks ' }),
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
