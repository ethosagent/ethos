// Fire-and-forget goal notification hooks (`goal_completed`, `goal_exhausted`, `goal_failed`, `goal_awaiting_human`,
// `goal_needs_clarification`) and the claiming `before_goal_complete` gate.
//
// Split out of index.ts to hold the source-size gate; the code is unchanged. This class only fires hooks: it never
// writes goal status (single owner: `GoalRunner`).
import type {
  Goal,
  GoalAwaitingHumanPayload,
  GoalCompletedPayload,
  GoalExhaustedPayload,
  GoalFailedPayload,
  GoalOrigin,
  HookRegistry,
  Verdict,
} from '@ethosagent/types';

export class GoalHookEmitter {
  constructor(private readonly hooks: HookRegistry | undefined) {}

  fireGoalCompleted(
    goal: {
      id: string;
      title: string;
      origin: GoalOrigin;
      personalityId: string;
      costUsd: number | null;
      startedAt: number;
    },
    output: string,
    summary?: string,
  ): void {
    if (!this.hooks) return;
    const payload: GoalCompletedPayload = {
      goalId: goal.id,
      title: goal.title,
      summary: summary ?? '',
      outputMd: output,
      origin: goal.origin,
      personalityId: goal.personalityId,
      costUsd: goal.costUsd,
      durationMs: Date.now() - goal.startedAt,
    };
    void this.hooks.fireVoid('goal_completed', payload);
  }

  fireGoalExhausted(
    goal: { id: string; title: string; origin: GoalOrigin; personalityId: string },
    output: string,
    verdict: Verdict | null,
  ): void {
    if (!this.hooks) return;
    const payload: GoalExhaustedPayload = {
      goalId: goal.id,
      title: goal.title,
      bestAttemptOutput: output,
      verdict,
      origin: goal.origin,
      personalityId: goal.personalityId,
    };
    void this.hooks.fireVoid('goal_exhausted', payload);
  }

  fireGoalFailed(
    goal: { id: string; title: string; origin: GoalOrigin; personalityId: string },
    errorText: string,
    outputPartial: string,
  ): void {
    if (!this.hooks) return;
    const payload: GoalFailedPayload = {
      goalId: goal.id,
      title: goal.title,
      errorText,
      outputPartial,
      origin: goal.origin,
      personalityId: goal.personalityId,
    };
    void this.hooks.fireVoid('goal_failed', payload);
  }

  async fireBeforeGoalComplete(
    goal: Goal,
    summary: string,
    output: string,
  ): Promise<{ rejected: boolean; reason?: string }> {
    if (!this.hooks) return { rejected: false };
    const verdict = await this.hooks.fireClaiming('before_goal_complete', {
      goalId: goal.id,
      summary,
      outputMd: output,
      acceptanceCriteria: goal.acceptanceCriteria,
    });
    if (verdict.handled) return { rejected: true, reason: verdict.reason };
    return { rejected: false };
  }

  fireGoalAwaitingHuman(
    goal: Goal,
    info: Pick<GoalAwaitingHumanPayload, 'kind' | 'reason' | 'tier'>,
  ): void {
    if (!this.hooks) return;
    const payload: GoalAwaitingHumanPayload = {
      goalId: goal.id,
      title: goal.title,
      origin: goal.origin,
      personalityId: goal.personalityId,
      ...info,
    };
    void this.hooks.fireVoid('goal_awaiting_human', payload);
  }

  fireGoalNeedsClarification(goalId: string, reason: string): void {
    if (!this.hooks) return;
    void this.hooks.fireVoid('goal_needs_clarification', { goalId, reason });
  }
}
