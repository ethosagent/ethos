import type { CreateAgentLoopResult } from '@ethosagent/wiring';
import type { GoalCardReview } from '../commands/gateway-approval';

// Finds a loop's composed goal verification again (`CreateAgentLoopResult.goals`, built by wiring's
// `createGoalVerification`) from the loop object alone. The gateway holds `bots[i].loop`, not the whole
// `createAgentLoop` result, and every bot loop composes its OWN review service (its own runner) over the
// one goals.db, so a card click must reach the service of the bot that posted the card: that service's
// runner is the one that resumes the goal. `createAgentLoop` (../wiring.ts) calls `rememberLoopGoals` once
// per loop it builds; a WeakMap means a disposed loop is not kept alive by it.
//
// What this guarantees, and what enforces it (rule 12):
//   - a click is decided by the receiving bot's service ... `routeGoalCardReview`; pinned by
//       __tests__/goal-review-registry.test.ts "routes a card click to the review service of the bot ...".
//   - a bot with no verifier answers a reason, not a throw ... same file, "a bot with no composed review ...".
//   - the card path never uses `LoopGoals.review`: the channel path is `decideApproval`, which checks the
//       configured approvers, never `approveDraft({ operator: true })` ...... `routeGoalCardReview` calls only
//       `decideApproval`; pinned by "routes a card click ..." (the stub has no other method).
//
// `goalApprovalCardsFor` (commands/gateway-approval.ts) reads it for the cards. This file imports only types from
// gateway-approval, so ../wiring.ts can import it without a runtime import cycle.
//
// Limitation (no enforcer): team loops (`createTeamAgentLoop`) are not remembered, so a goal parked on a team
// bot gets the text fallback (web path and CLI), not a card.

const byLoop = new WeakMap<object, CreateAgentLoopResult['goals']>();

export function rememberLoopGoals(loop: object, goals: CreateAgentLoopResult['goals']): void {
  byLoop.set(loop, goals);
}

export function goalGoalsForLoop(loop: object): CreateAgentLoopResult['goals'] | undefined {
  return byLoop.get(loop);
}

/** The `wireApprovalFlow` seam: one object that hands each click to the service of the bot it arrived on. */
export function routeGoalCardReview(
  bots: ReadonlyArray<{ botKey: string; loop: object }>,
): GoalCardReview {
  return {
    async decideApproval(event) {
      const bot = bots.find((b) => b.botKey === event.botKey);
      const review = bot ? goalGoalsForLoop(bot.loop)?.review : undefined;
      if (!review) {
        return {
          ok: false,
          reason:
            'goal check approval is not enabled for this bot; use the web UI or `ethos goals`',
        };
      }
      return review.decideApproval(event);
    },
  };
}
