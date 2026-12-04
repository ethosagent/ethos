import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Why this test exists: `runGatewayStart` is a ~2000-line function that cannot be run in a unit test, and the
// two calls below are what turn verifier-first goals ON for channels. A refactor that drops the 3rd argument
// (the cards) or the `goalReview` seam would silently leave goals parked with no card and every card click
// answered "not available". These are source pins, the same trade `every-started-adapter.test.ts` makes: they
// prove the call SHAPE is there, not the runtime behaviour (that is goal-review-registry.test.ts and
// gateway-goal-approval.test.ts).

const src = readFileSync(join(import.meta.dirname, '..', 'commands', 'gateway.ts'), 'utf8');

describe('gateway wires goal approval cards', () => {
  it('each bot loop registerGoalNotifications gets cards as its 3rd argument, with the logger', () => {
    expect(src).toMatch(
      /registerGoalNotifications\(\s*bot\.loop\.hooks,\s*sendGoalNote,\s*cards,\s*goalLog\s*\)/,
    );
    expect(src).toMatch(
      /goalApprovalCardsFor\(\{\s*loop: bot\.loop,\s*botKey: bot\.botKey,\s*adapters\s*\}\)/,
    );
  });

  it('the system loop gets cards too, scoped to no bot', () => {
    expect(src).toMatch(
      /registerGoalNotifications\(\s*systemLoop\.hooks,\s*sendGoalNote,\s*goalApprovalCardsFor\(\{\s*loop: systemLoop,\s*adapters\s*\}\),\s*goalLog,?\s*\)/,
    );
  });

  it('wireApprovalFlow receives a goalReview that routes by the goal owning loop', () => {
    expect(src).toMatch(/goalReview:\s*routeGoalCardReview\(goalHost\)/);
  });

  it('the gateway host runs the approved-goal sweep over the loops it owns (P28)', () => {
    expect(src).toMatch(
      /startGoalResumeSweep\(\{\s*sweep: \(\) => resumeApprovedGoals\(goalHost\)/,
    );
  });

  it('the channel path never uses the CLI/web review entry (approveDraft with operator: true)', () => {
    expect(src).not.toMatch(/\.review\b/);
    expect(src).not.toMatch(/approveDraft/);
  });
});
