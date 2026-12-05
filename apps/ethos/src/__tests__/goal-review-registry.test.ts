import type { ApprovalDecisionEvent } from '@ethosagent/types';
import type { CreateAgentLoopResult } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { rememberLoopGoals, routeGoalCardReview } from '../lib/goal-review-registry';

// `routeGoalCardReview`: a card click is decided by the review service of the loop that OWNS the goal. These pins
// are cited by the header of lib/goal-review-registry.ts.

type Goals = CreateAgentLoopResult['goals'];

function loopWith(personalityOfGoal: Record<string, string>, decide?: ReturnType<typeof vi.fn>) {
  const loop = {};
  const goals = {
    store: {
      get: (id: string) =>
        personalityOfGoal[id] ? { personalityId: personalityOfGoal[id] } : undefined,
    },
    review: decide ? { decideApproval: decide } : undefined,
  } as unknown as Goals;
  rememberLoopGoals(loop, goals);
  return loop;
}

const event = (approvalId: string): ApprovalDecisionEvent & { platform: string; botKey: string } =>
  ({ approvalId, decision: 'allow', decidedBy: 'U1', platform: 'slack', botKey: 'bot-a' }) as never;

describe('routeGoalCardReview', () => {
  it("routes by the goal's owning loop", async () => {
    const mine = vi.fn(async () => ({ ok: true as const }));
    const owner = vi.fn(async () => ({ ok: true as const }));
    const received = loopWith({ g_01: 'coder' }, mine);
    const ownerLoop = loopWith({ g_01: 'coder' }, owner);
    const host = {
      bots: [
        { botKey: 'bot-a', loop: received },
        { botKey: 'bot-b', loop: ownerLoop, binding: { type: 'personality', name: 'coder' } },
      ],
    };
    await routeGoalCardReview(host).decideApproval(event(`goal-checks:g_01:2:${'a'.repeat(12)}`));
    expect(owner).toHaveBeenCalledTimes(1);
    expect(mine).not.toHaveBeenCalled();
  });

  it('a bot with no composed review answers a reason, not a throw', async () => {
    const host = { bots: [{ botKey: 'bot-a', loop: loopWith({}) }] };
    const out = await routeGoalCardReview(host).decideApproval(
      event(`goal-checks:g_01:2:${'a'.repeat(12)}`),
    );
    expect(out).toMatchObject({ ok: false });
  });

  it("a malformed card id falls back to the received bot's service, which refuses it", async () => {
    const decide = vi.fn(async () => ({
      ok: false as const,
      reason: 'not a goal-checks approval id',
    }));
    const host = { bots: [{ botKey: 'bot-a', loop: loopWith({}, decide) }] };
    const out = await routeGoalCardReview(host).decideApproval(event('goal-checks:garbage'));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ ok: false, reason: 'not a goal-checks approval id' });
  });
});
