import { describe, expect, it, vi } from 'vitest';
import { goalApprovalCardsFor } from '../../commands/gateway-approval';
import {
  goalGoalsForLoop,
  rememberLoopGoals,
  resumeApprovedGoals,
  routeGoalCardReview,
} from '../goal-review-registry';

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

  // Goals the stub store knows, by id, with the personality that owns each.
  const owned = (personalityId: string, review: object, executor?: object) =>
    ({
      store: { get: (id: string) => ({ id, personalityId }) },
      executor: executor ?? {},
      verification: { latestDraft: () => null, getLock: () => null, saveDraft: vi.fn() },
      review,
      composed: { channelApprovers: () => new Set(['U1']) },
    }) as never;
  const ok = () => ({ decideApproval: vi.fn(async () => ({ ok: true as const })) });
  const event = (botKey: string) =>
    ({ approvalId: 'goal-checks:g1:1:abc', platform: 'telegram', botKey }) as never;

  it("routes by the goal's owning loop: the bot bound to its personality, not the bot that got the click", async () => {
    const reviewA = ok();
    const reviewB = ok();
    const a = loop();
    const b = loop();
    rememberLoopGoals(a, owned('alice', reviewA));
    rememberLoopGoals(b, owned('alice', reviewB));
    const router = routeGoalCardReview({
      bots: [
        { botKey: 'tg:a', loop: a, binding: { type: 'personality', name: 'alice' } },
        { botKey: 'tg:b', loop: b, binding: { type: 'personality', name: 'bob' } },
      ],
    });
    // The click arrives on bot B, but the goal is alice's: bot A's service decides it.
    expect(await router.decideApproval(event('tg:b'))).toEqual({ ok: true });
    expect(reviewA.decideApproval).toHaveBeenCalledTimes(1);
    expect(reviewB.decideApproval).not.toHaveBeenCalled();
  });

  it("a system-loop goal is decided by the system loop's service, whichever bot the click arrived on", async () => {
    const reviewSys = ok();
    const reviewB = ok();
    const sys = loop();
    const b = loop();
    rememberLoopGoals(sys, owned('system-p', reviewSys));
    rememberLoopGoals(b, owned('system-p', reviewB));
    const router = routeGoalCardReview({
      systemLoop: sys,
      bots: [{ botKey: 'tg:b', loop: b, binding: { type: 'personality', name: 'bob' } }],
    });
    await router.decideApproval(event('tg:b'));
    expect(reviewSys.decideApproval).toHaveBeenCalledTimes(1);
    expect(reviewB.decideApproval).not.toHaveBeenCalled();
  });

  it('M23: a card click only ever reaches decideApproval, never the operator approveDraft/rejectDraft', async () => {
    const review = {
      decideApproval: vi.fn(async () => ({
        ok: false as const,
        reason: 'U9 is not a configured approver',
      })),
      approveDraft: vi.fn(),
      rejectDraft: vi.fn(),
    };
    const a = loop();
    rememberLoopGoals(a, owned('alice', review));
    const router = routeGoalCardReview({
      bots: [{ botKey: 'tg:a', loop: a, binding: { type: 'personality', name: 'alice' } }],
    });
    expect(await router.decideApproval(event('tg:a'))).toMatchObject({ ok: false });
    expect(review.decideApproval).toHaveBeenCalledTimes(1);
    expect(review.approveDraft).not.toHaveBeenCalled();
    expect(review.rejectDraft).not.toHaveBeenCalled();
  });

  it('falls back to the receiving bot when no loop owns the goal', async () => {
    const reviewB = ok();
    const b = loop();
    rememberLoopGoals(b, owned('nobody', reviewB));
    const router = routeGoalCardReview({ bots: [{ botKey: 'tg:b', loop: b }] });
    await router.decideApproval(event('tg:b'));
    expect(reviewB.decideApproval).toHaveBeenCalledTimes(1);
  });

  it('the sweep resumes each goal on its owning loop only', async () => {
    const seen: Record<string, string[]> = { a: [], sys: [] };
    const exec = (name: string) => ({
      resumeApproved: async (owns: (g: { personalityId: string }) => boolean) => {
        for (const p of ['alice', 'system-p']) if (owns({ personalityId: p })) seen[name]?.push(p);
        return [];
      },
    });
    const a = loop();
    const sys = loop();
    rememberLoopGoals(a, owned('alice', {}, exec('a')));
    rememberLoopGoals(sys, owned('system-p', {}, exec('sys')));
    await resumeApprovedGoals({
      systemLoop: sys,
      bots: [{ botKey: 'tg:a', loop: a, binding: { type: 'personality', name: 'alice' } }],
    });
    expect(seen).toEqual({ a: ['alice'], sys: ['system-p'] });
  });

  it('a bot with no composed review service answers with a reason, never a throw', async () => {
    const a = loop();
    rememberLoopGoals(a, goalsWith(undefined));
    const router = routeGoalCardReview({ bots: [{ botKey: 'tg:a', loop: a }] });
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
