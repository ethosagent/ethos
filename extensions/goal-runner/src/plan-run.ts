// The planning turn's event stream: drained to the end, the plan text and any error collected.
//
// Split out of index.ts to hold the source-size gate; the loop body is unchanged. It appends `usage` and `error`
// events and aborts the run on a budget breach; it never writes goal status (single owner: `GoalRunner`).
import { answerSuffix, type Goal, type GoalStore } from '@ethosagent/types';
import type { GoalRunnerConfig } from './config';
import type { GoalWorkspaceHooks } from './workspace-port';

export interface PlanStreamResult {
  planText: string;
  accumulated: string;
  planError: string | undefined;
}

export async function drainPlanStream(
  deps: {
    store: Pick<GoalStore, 'appendEvent'>;
    ws: GoalWorkspaceHooks;
    runPlan: NonNullable<GoalRunnerConfig['runPlan']>;
  },
  goal: Goal,
  controller: AbortController,
  sessionKey: string,
  prompt: string,
): Promise<PlanStreamResult> {
  let planText = '';
  let accumulated = '';
  let costUsd = 0;
  let planError: string | undefined;
  // Drained to the end, never `return` on `error` inside the loop: AgentLoop
  // yields `error` before its usage flush and trace close (and `done` before
  // its turn-end work), and closing the generator skips them (F07). The goal
  // is finalized by the caller, once the iterator is exhausted. Pinned by
  // `__tests__/turn-tail.test.ts`.
  for await (const event of deps.runPlan(sessionKey, prompt, {
    abortSignal: controller.signal,
    origin: goal.origin,
    ...(goal.personalityId ? { personalityId: goal.personalityId } : {}),
    ...(goal.userId ? { userId: goal.userId } : {}),
  })) {
    if (planError !== undefined) continue;
    switch (event.type) {
      case 'text_delta':
        accumulated += event.text;
        break;
      case 'usage':
        costUsd += event.estimatedCostUsd;
        deps.store.appendEvent(goal.id, 'usage', {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          estimatedCostUsd: event.estimatedCostUsd,
        });
        if (deps.ws.overBudget(goal, costUsd)) {
          controller.abort();
        }
        break;
      case 'error':
        deps.store.appendEvent(goal.id, 'error', { error: event.error, code: event.code });
        planError = event.error;
        break;
      case 'done':
        // A `returnDirect` tool's answer arrives only as `done.text`, after
        // any preamble that streamed: the plan is the whole reply
        // (`answerSuffix`, @ethosagent/types).
        planText = accumulated + answerSuffix(accumulated, event.text);
        break;
      default:
        break;
    }
  }
  return { planText, accumulated, planError };
}
