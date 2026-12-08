// A run stopped by its goal's `maxCostUsd` (the cost cap) says so.
//
// The runner aborts the turn when spend passes the cap, and the real AgentLoop answers an abort with
// an `error` event ("Aborted", code `aborted`), which used to end the goal `failed` with just that
// word. `stopForBudget` marks the run's signal before aborting; `budgetStopEvent` swaps the abort's
// error event for the cap text and the `budget_exceeded` code; `budgetStopOf` lets the finalizer
// read the mark. Pinned by `__tests__/budget-stop.test.ts`. Mission-runner matches `COST_CAP_PREFIX`
// on `goal.errorText` (`createOnGoalEnded`); `packages/wiring/src/__tests__/mission-cost-cap.test.ts`
// pins that both sides spell it the same.

import type { GoalSpend } from './workspace-port';

/** The `code` of the `error` event, and the stable start of the `errorText`, of a cost-cap stop. */
export const BUDGET_STOP_CODE = 'budget_exceeded';
export const COST_CAP_PREFIX = "Stopped at the goal's cost cap";

interface BudgetStop {
  spentUsd: number;
  capUsd: number;
}

const stops = new WeakMap<AbortSignal, BudgetStop>();

const money = (n: number): string => `$${n.toFixed(2)}`;

/** The text a cost-cap stop writes to the goal. */
export function costCapText(stop: BudgetStop): string {
  return `${COST_CAP_PREFIX}: spent ${money(stop.spentUsd)} of ${money(stop.capUsd)}.`;
}

/** Marks the run as stopped by its cost cap, then aborts it. `ws.spend` is the total the cap compares against. */
export function stopForBudget(
  controller: AbortController,
  ws: { spend(goalId: string, llmUsd: number): GoalSpend },
  goal: { id: string; maxCostUsd?: number | null | undefined },
  llmUsd: number,
): void {
  stops.set(controller.signal, {
    spentUsd: ws.spend(goal.id, llmUsd).totalUsd,
    capUsd: goal.maxCostUsd ?? 0,
  });
  controller.abort();
}

/** What the run was stopped for, when it was stopped by its cost cap. */
export function budgetStopOf(signal: AbortSignal): BudgetStop | undefined {
  return stops.get(signal);
}

/** The abort's own `error` event becomes the cap stop; any other event is returned as it came. */
export function budgetStopEvent(
  signal: AbortSignal,
  event: { error: string; code: string },
): { error: string; code: string } {
  const stop = stops.get(signal);
  return stop !== undefined && event.code === 'aborted'
    ? { error: costCapText(stop), code: BUDGET_STOP_CODE }
    : { error: event.error, code: event.code };
}
