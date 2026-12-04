import { type CreateAgentLoopResult, GOAL_CHECKS_CARD_PREFIX } from '@ethosagent/wiring';
import type { GoalCardReview } from '../commands/gateway-approval';

// Finds a loop's composed goal verification again (`CreateAgentLoopResult.goals`, built by wiring's
// `createGoalVerification`) from the loop object alone. The gateway holds `bots[i].loop`, not the whole
// `createAgentLoop` result, and every bot loop composes its OWN review service (its own runner) over the
// one goals.db, so a card click must reach the service of the loop that OWNS the goal (not the bot that posted the card). `createAgentLoop` (../wiring.ts) calls `rememberLoopGoals` once
// per loop it builds; a WeakMap means a disposed loop is not kept alive by it.
//
// What this guarantees, and what enforces it (rule 12):
//   - a click is decided by the service of the loop that OWNS the goal (the bot bound to its personality, else the
//       system loop), not the bot that received it ... `routeGoalCardReview` / `goalOwnerLoop`; pinned by
//       __tests__/goal-review-registry.test.ts "routes by the goal's owning loop".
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

/** The loops of one gateway host: each bot (with what it is bound to) and the system loop. */
export interface GoalHostLoops {
  bots: ReadonlyArray<{ botKey: string; loop: object; binding?: { type: string; name?: string } }>;
  systemLoop?: object | undefined;
}

/**
 * The loop that OWNS a goal: the bot bound to the goal's personality, else the system loop. A goal runs, is
 * reviewed and is resumed on this loop (its runner, workdir and sandbox), whichever bot a card click or an
 * approval arrived on. Pinned by __tests__/goal-review-registry.test.ts "routes by the goal's owning loop".
 */
export function goalOwnerLoop(personalityId: string, host: GoalHostLoops): object | undefined {
  const bound = host.bots.find(
    (b) => b.binding?.type === 'personality' && b.binding.name === personalityId,
  );
  return bound?.loop ?? host.systemLoop;
}

/**
 * The host sweep (P28) for a gateway: each loop's runner resumes the approved goals it OWNS, so a goal starts on
 * the loop that holds its workspace and bot, not on whichever process approved it. Pinned by
 * __tests__/goal-review-registry.test.ts "the sweep resumes each goal on its owning loop only".
 */
export async function resumeApprovedGoals(host: GoalHostLoops): Promise<string[]> {
  const started: string[] = [];
  for (const loop of [
    ...(host.systemLoop ? [host.systemLoop] : []),
    ...host.bots.map((b) => b.loop),
  ]) {
    const goals = goalGoalsForLoop(loop);
    started.push(
      ...((await goals?.executor.resumeApproved(
        (g) => (goalOwnerLoop(g.personalityId, host) ?? host.bots[0]?.loop) === loop,
      )) ?? []),
    );
  }
  return started;
}

/** The `wireApprovalFlow` seam: one object that hands each click to the review service of the goal's owning loop. */
export function routeGoalCardReview(host: GoalHostLoops): GoalCardReview {
  return {
    async decideApproval(event) {
      const received = host.bots.find((b) => b.botKey === event.botKey);
      const goalId =
        (event.approvalId ?? '').slice(GOAL_CHECKS_CARD_PREFIX.length).split(':')[0] ?? '';
      const personalityId = [received?.loop, host.systemLoop]
        .map((l) => (l ? goalGoalsForLoop(l)?.store.get(goalId)?.personalityId : undefined))
        .find((p) => p !== undefined);
      const owner =
        (personalityId !== undefined ? goalOwnerLoop(personalityId, host) : undefined) ??
        received?.loop;
      const review = owner ? goalGoalsForLoop(owner)?.review : undefined;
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
