// The planning turn's event stream: drained to the end, the plan text and any error collected.
//
// Split out of index.ts to hold the source-size gate; the loop body is unchanged. `runPlanningPhase` (the whole planning
// phase) moved here unchanged; `GoalRunner` binds its status/lease closures into `PlanPhaseDeps`. It appends `usage` and `error`
// events and aborts the run on a budget breach; it never writes goal status (single owner: `GoalRunner`).
import {
  answerSuffix,
  type Goal,
  type GoalStatus,
  type GoalStore,
  type HookRegistry,
} from '@ethosagent/types';
import { budgetStopEvent, budgetStopOf, costCapText, stopForBudget } from './budget-stop';
import type { GoalRunnerConfig, GoalRunnerVerifierMode } from './config';
import type { GoalHookEmitter } from './goal-hooks';
import { noChecksSummary, noteRefused } from './plan-refusals';
import {
  GOAL_AUTONOMY_DIRECTIVE,
  planningDirective,
  renderGoalPrompt,
  renderPlanPrompt,
} from './prompts';
import { abortedPromise, isTransientError, TRANSIENT_RETRY_DELAYS_MS } from './run-support';
import type { GoalVerifierPort } from './verifier-port';
import type { GoalWorkspaceHooks } from './workspace-port';

/**
 * The cost to write onto a goal that ends `failed`, only when something was spent. `onGoalEnded`
 * settles a mission goal's budget hold with `goal.costUsd`, and a null cost settles the WHOLE hold
 * (mission-runner `createOnGoalEnded`). Pinned by `__tests__/planning.test.ts` (c2, c3, c4).
 */
export const spent = (costUsd: number): { costUsd?: number } => (costUsd > 0 ? { costUsd } : {});

export interface PlanStreamResult {
  planText: string;
  accumulated: string;
  planError: string | undefined;
  /** The `code` of the `error` event behind `planError`. */
  planErrorCode: string | undefined;
  /** The sum of the turn's `usage` events. */
  costUsd: number;
  /** The short names of the calls the unattended approval gate refused (`refusedLabel`), one per call. */
  refused: string[];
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
  /** Spend of the earlier tries of this plan phase, so the budget cap sees the running total. */
  priorUsd = 0,
): Promise<PlanStreamResult> {
  let planText = '';
  let accumulated = '';
  let costUsd = 0;
  let planError: string | undefined;
  let planErrorCode: string | undefined;
  const refused: string[] = [];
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
    // After an error only `usage` is still read: a failed try's spend counts toward the cap.
    if (planError !== undefined && event.type !== 'usage') continue;
    switch (event.type) {
      case 'text_delta':
        accumulated += event.text;
        break;
      case 'tool_end':
        if (!event.ok) noteRefused(refused, event.error ?? event.result);
        break;
      case 'usage':
        costUsd += event.estimatedCostUsd;
        deps.store.appendEvent(goal.id, 'usage', {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          estimatedCostUsd: event.estimatedCostUsd,
        });
        if (deps.ws.overBudget(goal, priorUsd + costUsd)) {
          stopForBudget(controller, deps.ws, goal, priorUsd + costUsd);
        }
        break;
      case 'error': {
        const stopped = budgetStopEvent(controller.signal, event);
        deps.store.appendEvent(goal.id, 'error', stopped);
        planError = stopped.error;
        planErrorCode = stopped.code;
        break;
      }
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
  return { planText, accumulated, planError, planErrorCode, costUsd, refused };
}

/**
 * `drainPlanStream` with the attempt loop's bounded transient retry (`isTransientError`,
 * `TRANSIENT_RETRY_DELAYS_MS`): a transient `error` event re-runs the SAME plan session with a
 * continuation message after a backoff that an abort cuts short. Spend and text accumulate across
 * tries. Pinned by `__tests__/planning-transient.test.ts`.
 */
export async function drainPlanStreamWithRetry(
  deps: Parameters<typeof drainPlanStream>[0] & {
    sleep: (ms: number) => Promise<void>;
    onSpend: (costUsd: number) => void;
  },
  goal: Goal,
  controller: AbortController,
  sessionKey: string,
  prompt: string,
): Promise<PlanStreamResult> {
  let spentUsd = 0;
  let text = '';
  const refused: string[] = [];
  let message = prompt;
  for (let retries = 0; ; retries++) {
    const r = await drainPlanStream(deps, goal, controller, sessionKey, message, spentUsd);
    spentUsd += r.costUsd;
    deps.onSpend(spentUsd);
    text += r.accumulated;
    refused.push(...r.refused);
    const out = { ...r, accumulated: text, costUsd: spentUsd, refused: [...refused] };
    if (
      r.planError === undefined ||
      controller.signal.aborted ||
      retries >= TRANSIENT_RETRY_DELAYS_MS.length ||
      !isTransientError(r.planError, r.planErrorCode ?? '')
    ) {
      return out;
    }
    const delayMs = TRANSIENT_RETRY_DELAYS_MS[retries] ?? 0;
    deps.store.appendEvent(goal.id, 'turn_text', {
      text: `↻ Transient error while planning — retrying (${retries + 1}/${TRANSIENT_RETRY_DELAYS_MS.length}) after ${delayMs / 1000}s: ${r.planError}`,
    });
    message =
      `The previous request failed transiently (${r.planError}). ` +
      'Continue planning from where you left off.';
    await Promise.race([deps.sleep(delayMs), abortedPromise(controller.signal)]);
  }
}

/** What `runPlanningPhase` uses of the runner: its stores and ports, and its bound status/lease closures. */
export interface PlanPhaseDeps<C extends AbortController> {
  store: Pick<GoalStore, 'appendEvent' | 'get'>;
  ws: GoalWorkspaceHooks;
  runPlan: GoalRunnerConfig['runPlan'];
  /** Backoff sleep for transient-error retries (the runner's `sleepFn`). */
  sleep: (ms: number) => Promise<void>;
  hooks: HookRegistry | undefined;
  verifier: GoalVerifierPort | undefined;
  verifierMode: GoalRunnerVerifierMode;
  notify: Pick<GoalHookEmitter, 'fireGoalFailed'>;
  setStatus(
    run: C | undefined,
    goalId: string,
    status: GoalStatus,
    extra?: Parameters<GoalStore['updateStatus']>[2],
  ): boolean;
  release(goalId: string, run: C): void;
  endIfStopped(goalId: string, run: C): boolean;
  stoppedByShutdown(run: C): boolean;
  interruptForShutdown(goalId: string, run: C, outputPartial: string): void;
}

/**
 * Run the mandatory planning phase: a read-only turn that investigates and
 * produces the plan. On success the plan is persisted, status returns to
 * 'running', and plan_ready is appended; returns true so the attempt loop
 * proceeds. On an error event, empty plan, or abort, the goal is finalized
 * (failed / interrupted / cancelled) and false is returned — guaranteeing
 * "no plan, no execution". Returns true immediately when no planning callback
 * is wired (planning skipped).
 */
export async function runPlanningPhase<C extends AbortController>(
  d: PlanPhaseDeps<C>,
  goal: Goal,
  controller: C,
): Promise<boolean> {
  const runPlan = d.runPlan;
  if (!runPlan) return true;

  const sessionKey = `goal:${goal.id}:plan`;
  d.setStatus(controller, goal.id, 'planning');
  d.store.appendEvent(goal.id, 'plan_start', { sessionKey });

  // Inject the planning directive + goal spec into the plan session's system
  // prompt (mirrors the per-attempt injector). Cleaned up before returning.
  let cleanupInjector: (() => void) | undefined;
  if (d.hooks) {
    cleanupInjector = d.hooks.registerModifying('before_prompt_build', async (payload) => {
      if (payload.sessionId !== sessionKey) return null;
      return {
        prependSystem: `${renderGoalPrompt(goal, d.verifier)}\n\n${planningDirective(d.verifierMode)}\n\n${GOAL_AUTONOMY_DIRECTIVE}`,
      };
    });
  }

  // What the planning turn spent is written onto the failed goal (`spent`).
  let planCostUsd = 0;
  const finalizeFailed = (errorText: string): false => {
    if (d.setStatus(controller, goal.id, 'failed', { errorText, ...spent(planCostUsd) })) {
      d.notify.fireGoalFailed(goal, errorText, '');
    }
    cleanupInjector?.();
    d.release(goal.id, controller);
    return false;
  };

  let planText = '';
  let accumulated = '';
  let planError: string | undefined;
  let refused: string[] = [];

  try {
    ({
      planText,
      accumulated,
      planError,
      refused,
      costUsd: planCostUsd,
    } = await drainPlanStreamWithRetry(
      {
        store: d.store,
        ws: d.ws,
        runPlan,
        sleep: d.sleep,
        onSpend: (usd) => {
          planCostUsd = usd;
        },
      },
      goal,
      controller,
      sessionKey,
      renderPlanPrompt(goal, d.verifier, d.verifierMode),
    ));
  } catch (err) {
    if (d.endIfStopped(goal.id, controller)) return false;
    const msg = err instanceof Error ? err.message : String(err);
    d.store.appendEvent(goal.id, 'error', { error: msg, code: 'planning_failed' });
    return finalizeFailed(`Planning failed: ${msg}`);
  } finally {
    cleanupInjector?.();
  }

  // A shutdown abort surfaces as an `aborted` error event; it is an
  // interruption, not a planning failure.
  if (d.stoppedByShutdown(controller)) {
    d.interruptForShutdown(goal.id, controller, '');
    return false;
  }
  // Cancelled mid-plan (the abort also surfaces as an `aborted` error event).
  if (d.endIfStopped(goal.id, controller)) return false;
  // The cost cap stopped the plan: say so, whether or not the abort surfaced as an error event.
  const capStop = budgetStopOf(controller.signal);
  if (capStop !== undefined) return finalizeFailed(costCapText(capStop));
  if (planError !== undefined) return finalizeFailed(`Planning failed: ${planError}`);

  // Aborted mid-plan: cancel() already set 'cancelled'; a budget abort leaves
  // status at 'planning' — mark it interrupted. Either way, no attempt runs.
  if (controller.signal.aborted) {
    if (d.store.get(goal.id)?.status === 'planning') {
      d.setStatus(controller, goal.id, 'interrupted', { errorText: 'Planning interrupted' });
    }
    d.release(goal.id, controller);
    return false;
  }

  const plan = (planText || accumulated).trim();
  if (!plan) {
    return finalizeFailed('Planning produced no plan');
  }

  // Persist the plan and return to 'running'; the attempt loop takes over.
  // The plan turn's cost is a `usage` event: `stampSpend` (goal-cost.ts) adds it to every later total.
  if (planCostUsd > 0)
    d.store.appendEvent(goal.id, 'usage', { source: 'plan', costUsd: planCostUsd });
  d.setStatus(controller, goal.id, 'running', { planMd: plan });
  // Checks are owed but the turn saved none: say so plainly, with the refused calls, instead of a summary cut
  // from whatever text the turn streamed (the plan itself is still `planMd`).
  const noChecks =
    d.verifier !== undefined &&
    d.verifier.latestDraftRev(goal.id) === 0 &&
    d.verifier.needsApproval(goal).outcome === 'park';
  d.store.appendEvent(
    goal.id,
    'plan_ready',
    noChecks
      ? { summary: noChecksSummary(refused), noChecks: true, refused }
      : { summary: plan.slice(0, 200) },
  );
  return true;
}
