import { describe, expect, it, vi } from 'vitest';
import { goalApprovalCardsFor } from '../../commands/gateway-approval';
import { goalGoalsForLoop, rememberLoopGoals, routeGoalCardReview } from '../goal-review-registry';

// Why this test exists: every bot loop the gateway builds composes its OWN review service (its own runner)
// over the shared goals.db. A card click must be decided by the service of the bot that posted the card,
// because that service's runner is the one that resumes the goal. The registry (a WeakMap keyed by the loop
// object) is how the gateway finds a bot's composed goals again without threading them through six build sites.

const loop = (): object => ({});
const goalsWith = (review: object | undefined) =>
  ({
    store: { get: (id: string) => ({ id }) },
    verification: { latestDraft: () => null, getLock: () => null, saveDraft: vi.fn() },
    ...(review ? { review, composed: { channelApprovers: () => new Set(['U1']) } } : {}),
  }) as never;

describe('goal review registry', () => {
  it("remembers a loop's goals and forgets nothing it was not told", () => {
    const a = loop();
    const g = goalsWith({});
    rememberLoopGoals(a, g);
    expect(goalGoalsForLoop(a)).toBe(g);
    expect(goalGoalsForLoop(loop())).toBeUndefined();
  });

  it('routes a card click to the review service of the bot that received it', async () => {
    const reviewA = { decideApproval: vi.fn(async () => ({ ok: true as const })) };
    const reviewB = { decideApproval: vi.fn(async () => ({ ok: true as const })) };
    const a = loop();
    const b = loop();
    rememberLoopGoals(a, goalsWith(reviewA));
    rememberLoopGoals(b, goalsWith(reviewB));
    const router = routeGoalCardReview([
      { botKey: 'tg:a', loop: a },
      { botKey: 'tg:b', loop: b },
    ] as never);
    const event = {
      approvalId: 'goal-checks:g:1:abc',
      platform: 'telegram',
      botKey: 'tg:b',
    } as never;
    expect(await router.decideApproval(event)).toEqual({ ok: true });
    expect(reviewB.decideApproval).toHaveBeenCalledWith(event);
    expect(reviewA.decideApproval).not.toHaveBeenCalled();
  });

  it('a bot with no composed review service answers with a reason, never a throw', async () => {
    const a = loop();
    rememberLoopGoals(a, goalsWith(undefined));
    const router = routeGoalCardReview([{ botKey: 'tg:a', loop: a }] as never);
    const r = await router.decideApproval({ botKey: 'tg:a', platform: 'telegram' } as never);
    expect(r).toMatchObject({ ok: false });
    expect(
      await router.decideApproval({ botKey: 'nobody', platform: 'telegram' } as never),
    ).toMatchObject({
      ok: false,
    });
  });

  it('cards exist only for a loop that composed a verifier, and are scoped to that bot', () => {
    const withV = loop();
    const without = loop();
    rememberLoopGoals(withV, goalsWith({ decideApproval: vi.fn() }));
    rememberLoopGoals(without, goalsWith(undefined));
    expect(goalApprovalCardsFor({ loop: without, botKey: 'x', adapters: [] })).toBeUndefined();
    expect(goalApprovalCardsFor({ loop: withV, botKey: 'x', adapters: [] })).toBeDefined();
    expect(goalApprovalCardsFor({ loop: loop(), adapters: [] })).toBeUndefined();
  });
});
