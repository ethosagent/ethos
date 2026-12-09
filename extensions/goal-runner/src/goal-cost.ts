// What a goal spent, as the ONE number a mission budget hold settles at.
//
// `createOnGoalEnded` (mission-runner act/goal-ended.ts) settles a mission goal's hold with
// `goal.costUsd ?? hold.reservedUsd`, so an under-count frees budget the grant never allowed, and a
// null settles the whole hold. The whole spend of a goal is:
//   plan turn + every attempt + every judge/verifier call + the workspace's compute.
// Each part has a durable home, so the total survives a resume: the plan turn and judge calls are
// `usage` goal events (`source: 'plan'` / `'judge'`), an attempt is its `goal_attempts.cost_usd` row,
// compute is the workspace port's cumulative `computeCostUsd`.
// Enforcer: `stampSpend`, called by `GoalRunner.setStatus` on every ending write. Pinned by
// `__tests__/goal-cost.test.ts`.
// Limitation: a judge call that is not metered through a usage scope (a judge wired outside
// `MeteredProvider`) reports no spend, so it is not counted.

import type { GoalStatus, GoalStore } from '@ethosagent/types';
import type { GoalWorkspaceHooks } from './workspace-port';

type Extra = Parameters<GoalStore['updateStatus']>[2];

/** The statuses a mission settles on, and the `judging` write that records an attempt's end. */
const STAMPED: ReadonlySet<GoalStatus> = new Set([
  'judging',
  'completed',
  'exhausted',
  'failed',
  'cancelled',
]);

/** `GoalStore.appendEvent`'s `usage` events of one source, summed. */
function eventUsd(store: Pick<GoalStore, 'getEvents'>, goalId: string): number {
  let usd = 0;
  for (const e of store.getEvents(goalId)) {
    const source = e.payload.source;
    const cost = e.payload.costUsd;
    if (e.eventType === 'usage' && (source === 'plan' || source === 'judge')) {
      usd += typeof cost === 'number' ? cost : 0;
    }
  }
  return usd;
}

/**
 * `extra` with `costUsd` set to the goal's whole spend, for a write that ends (or judges) a run.
 * `extra.costUsd` on a write is the spend of the phase that is failing right now and has no row yet
 * (the attempt, or the plan turn). A `failed` write whose failing phase reports none is a stream that
 * died before its usage event: the spend is unknown, so it writes null and the hold settles whole.
 */
export function stampSpend(
  d: {
    store: Pick<GoalStore, 'getEvents' | 'getAttempts'>;
    ws: Pick<GoalWorkspaceHooks, 'spend'>;
  },
  goalId: string,
  status: GoalStatus,
  extra: Extra,
): Extra {
  if (!STAMPED.has(status)) return extra;
  const inFlight = extra?.costUsd ?? 0;
  if (status === 'failed' && inFlight <= 0) return { ...extra, costUsd: null };
  const attempts = d.store.getAttempts(goalId).reduce((sum, a) => sum + (a.costUsd ?? 0), 0);
  const llm = eventUsd(d.store, goalId) + attempts + inFlight;
  const total = d.ws.spend(goalId, llm).totalUsd;
  return total > 0 ? { ...extra, costUsd: total } : extra;
}

/**
 * What the goal spent before its attempt `n` runs: its plan turns and judge calls (`usage` events) and every earlier
 * attempt's row (compute is added by `ws.spend`). The cost cap (`maxCostUsd`) compares this plus the running
 * attempt's spend (`GoalRunner.runAttemptLoop`), so the cap holds across attempts, not per attempt. Pinned by
 * `__tests__/budget-stop.test.ts` ("the cap counts earlier attempts").
 */
export function priorSpendUsd(
  store: Pick<GoalStore, 'getEvents' | 'getAttempts'>,
  goalId: string,
  n: number,
): number {
  const attempts = store.getAttempts(goalId).filter((a) => a.n < n);
  return eventUsd(store, goalId) + attempts.reduce((sum, a) => sum + (a.costUsd ?? 0), 0);
}

/** The usage scope of a judge or verifier call: billed to the goal, and its spend recorded on it. */
export function judgeScope(
  store: Pick<GoalStore, 'appendEvent'>,
  goal: { id: string; personalityId: string },
): { attribution: { sourceRef: string; personalityId: string }; onSpend: (usd: number) => void } {
  return {
    attribution: { sourceRef: goal.id, personalityId: goal.personalityId },
    onSpend: (costUsd) => store.appendEvent(goal.id, 'usage', { source: 'judge', costUsd }),
  };
}
