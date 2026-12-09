import type {
  BacklogItem,
  Goal,
  MissionEvent,
  MissionStoreNoUpdate,
  VerificationLevel,
} from '@ethosagent/types';
import { missionActor } from '../actor';
import { payloadOf } from '../event-payload';
import type { MissionStateMachine } from '../state-machine';
import type { MissionBudget } from './budget';
import { findGoalHold } from './goal-hold';
import { REDRAFT_CAP, redraftEnds, redraftOf, redraftStopText, redraftWhy } from './redraft';

/**
 * The start of the `errorText` a goal runner writes when the goal's cost cap stopped it (goal-runner
 * `COST_CAP_PREFIX`; mission-runner never imports goal-runner, so `mission-cost-cap.test.ts` in
 * wiring pins that the two match).
 */
export const COST_CAP_TEXT_PREFIX = "Stopped at the goal's cost cap";

/**
 * A goal error that is a seed block, not a failure of the item's work: the folder differs, or the box could not be
 * reached. Anchored to the start of the goal's error text (the planner prefixes `Planning failed: `), so the same
 * words in the middle of an unrelated error never match. Pinned by `seed-requeue.test.ts`.
 */
export const SEED_BLOCK =
  /^(?:Planning failed: )?mission_seed_failed: (?:seed_folder_diverged|box_unavailable|box_probe_failed)/;
/** Seed requeues an item gets (counted from events, since its last retry) before it is failed for the owner to clear. */
export const SEED_REQUEUE_CAP = 6;
/** How long the bridge leaves a requeued item alone, derived from its newest requeued `goal_ended` event. */
export const SEED_RETRY_MS = 10 * 60_000;

/** Requeued `goal_ended` events of the item after its newest `retry` decision (a retry starts the count again). */
function requeuesSinceRetry(events: readonly MissionEvent[], itemId: string): number {
  let n = 0;
  for (const e of events) {
    let p: unknown;
    try {
      p = JSON.parse(e.payloadJson);
    } catch {
      continue; // An unreadable payload is not this item's.
    }
    if (typeof p !== 'object' || p === null) continue;
    if (e.kind === 'decision' && e.refId === itemId && Reflect.get(p, 'decision') === 'retry') {
      n = 0;
    } else if (
      e.kind === 'goal' &&
      Reflect.get(p, 'code') === 'goal_ended' &&
      Reflect.get(p, 'item_id') === itemId &&
      Reflect.get(p, 'requeued') === true
    ) {
      n += 1;
    }
  }
  return n;
}

/** Goal end statuses that leave the goal's uncommitted files behind in the workspace folder. */
const ABANDONED_STATUSES = new Set(['failed', 'exhausted', 'cancelled']);

/**
 * True when a goal of this mission other than `goalId` ended abandoned (failed, exhausted, cancelled) for a reason
 * that is not itself a seed block: such a goal can have left uncommitted files in the mission's folder, so a later
 * `seed_folder_diverged` is the mission's own doing (finding 7, `classifyFailure` `ownSeedLeftovers`). A heuristic:
 * the events do not name the diverged files' writer. Pinned by `diagnose-item.test.ts`.
 */
export function ownAbandonedGoal(events: readonly MissionEvent[], goalId: string): boolean {
  return events.some((e) => {
    if (e.kind !== 'goal') return false;
    const p = payloadOf(e);
    return (
      p.code === 'goal_ended' &&
      p.goal_id !== goalId &&
      p.requeued !== true &&
      typeof p.status === 'string' &&
      ABANDONED_STATUSES.has(p.status) &&
      !(typeof p.error === 'string' && SEED_BLOCK.test(p.error))
    );
  });
}

/** The goal-ended payloads of `itemId`, oldest first (unreadable payloads skipped). */
function endedOf(events: readonly MissionEvent[], itemId: string): Array<Record<string, unknown>> {
  return events
    .filter((e) => e.kind === 'goal')
    .map((e) => payloadOf(e))
    .filter((p) => p.code === 'goal_ended' && p.item_id === itemId);
}

/**
 * Every seed requeue the item ever had. A requeue ends a goal with no `retry` decision, so the bridge adds these to
 * the retry count for the goal port's `attempt`: the next start is a NEW goal, never the ended one the port would
 * dedupe to (`createMissionGoalPort` keys on the attempt). Pinned by `seed-requeue.test.ts`.
 */
export function seedRequeues(events: readonly MissionEvent[], itemId: string): number {
  return endedOf(events, itemId).filter((p) => p.requeued === true).length;
}

/**
 * True when `itemId` FAILED on a seed block (its newest goal end is a seed error past `SEED_REQUEUE_CAP`, not a
 * requeue) and the mission merged work into the main branch after that (an `action` event `git_merge` `done`):
 * the folder was checked against an older main, so the block may have cleared. `retryFailedItems` then retries it
 * under YOLO (counted, so at most `AUTO_RETRIES`). Limitation: a folder cleared by hand is not seen here.
 * Pinned by `seed-requeue.test.ts`.
 */
export function seedBlockMayHaveCleared(events: readonly MissionEvent[], itemId: string): boolean {
  let failedAt = -1;
  events.forEach((e, n) => {
    if (e.kind !== 'goal') return;
    const p = payloadOf(e);
    if (p.code !== 'goal_ended' || p.item_id !== itemId) return;
    failedAt =
      p.requeued !== true && typeof p.error === 'string' && SEED_BLOCK.test(p.error) ? n : -1;
  });
  if (failedAt < 0) return false;
  return events.slice(failedAt + 1).some((e) => {
    if (e.kind !== 'action') return false;
    const p = payloadOf(e);
    return p.class === 'git_merge' && p.phase === 'done';
  });
}

/**
 * Repairs an item left `in_goal` on a goal that already ended (a start after a seed requeue that the goal port
 * deduped to the ended goal, before `seedRequeues` keyed it apart): such a goal never ends again, so the item would
 * wait forever and hold the mission's one code slot. It is requeued like the seed block it came from
 * (`requeueAfterSeed`, the single writer, `relinked: true`), so the next start is a new goal. Returns the item ids.
 * Pinned by `seed-requeue.test.ts`.
 */
export function releaseEndedLinks(
  deps: {
    store: Pick<MissionStoreNoUpdate, 'listBacklog' | 'listEvents'>;
    machine: Pick<MissionStateMachine, 'requeueAfterSeed'>;
  },
  missionId: string,
): string[] {
  const out: string[] = [];
  const stuck = deps.store.listBacklog(missionId, 'in_goal').filter((i) => i.goalId !== null);
  if (stuck.length === 0) return out;
  const events = deps.store.listEvents(missionId);
  for (const item of stuck) {
    const ended = endedOf(events, item.id)
      .filter((p) => p.goal_id === item.goalId)
      .at(-1);
    // A cost-cap stop an older build failed, restored to wait for budget, is `settleBudgetStops`'s (budget-stop.ts).
    if (ended === undefined || item.goalId === null || ended.reason === 'budget_exceeded') continue;
    const error = typeof ended.error === 'string' ? { error: ended.error } : {};
    const moved = deps.machine.requeueAfterSeed(item.goalId, {
      status: typeof ended.status === 'string' ? ended.status : 'failed',
      verificationLevel: null,
      extra: { ...error, relinked: true },
    });
    if (moved !== null) out.push(item.id);
  }
  return out;
}

/** The terminal statuses `GoalRunnerConfig.onGoalEnded` reports (goal-runner `GoalTerminalStatus`). */
export type MissionGoalEndStatus = 'completed' | 'exhausted' | 'failed' | 'cancelled';

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'exhausted', 'failed', 'cancelled']);

/** How long after a goal's end its own notifier has to settle the item before the reconciler does. */
export const HEAL_GRACE_MS = 60_000;

/** What `healEndedGoals` reads of a goal: the goal store's row (`GoalStore.get`). */
export interface EndedGoalRow {
  status?: string | undefined;
  verificationLevel?: string | null | undefined;
  origin?: string | undefined;
  costUsd?: number | null | undefined;
  /** The goal's cost cap (`Goal.maxCostUsd`); `budget-stop.ts` compares a fresh goal's cap with it. */
  maxCostUsd?: number | null | undefined;
  errorText?: string | null | undefined;
  completedAt?: number | null | undefined;
}

/**
 * The general reconciler (audit finding 12): an item still `in_goal` whose goal the goal store already holds
 * terminal (its end notification was lost: a crash between the status write and the callback, a host with no
 * callback wired) goes through the normal goal-ended handling (`onGoalEnded`, `createOnGoalEnded`), exactly as
 * if the runner had reported it: done, failed, parked, a seed requeue or a budget wait. `interrupted` is not terminal (a
 * restart resumes it). A goal that ended under `HEAL_GRACE_MS` ago is left to its own notifier. Both paths
 * are idempotent: the state machine moves only an `in_goal` item and settles only a `held` hold. Returns the
 * item ids handed over. Pinned by `live-goal-reconcile.test.ts`.
 */
export function healEndedGoals(
  deps: {
    store: Pick<MissionStoreNoUpdate, 'listBacklog'>;
    goalWorkOf: (goalId: string) => EndedGoalRow | null | undefined;
    onGoalEnded: ReturnType<typeof createOnGoalEnded>;
    now?: () => number;
  },
  missionId: string,
): string[] {
  const out: string[] = [];
  const nowMs = (deps.now ?? Date.now)();
  for (const item of deps.store.listBacklog(missionId, 'in_goal')) {
    if (item.goalId === null) continue;
    const goal = deps.goalWorkOf(item.goalId);
    if (goal == null || goal.status === undefined || !TERMINAL.has(goal.status)) continue;
    if (typeof goal.completedAt === 'number' && nowMs - goal.completedAt < HEAL_GRACE_MS) continue;
    deps.onGoalEnded(
      {
        id: item.goalId,
        origin: (goal.origin ?? `mission:${missionId}`) as Goal['origin'],
        costUsd: goal.costUsd ?? null,
        errorText: goal.errorText ?? null,
      },
      goal.status as MissionGoalEndStatus,
      (goal.verificationLevel ?? null) as VerificationLevel | null,
    );
    out.push(item.id);
  }
  return out;
}

export interface GoalEndedDeps {
  store: Pick<MissionStoreNoUpdate, 'findBacklogByGoalId' | 'listReservations' | 'listEvents'>;
  machine: Pick<MissionStateMachine, 'settleBacklogForGoal' | 'requeueAfterSeed'>;
  budget: Pick<MissionBudget, 'settle'>;
}

const OUTCOME: Record<
  MissionGoalEndStatus,
  Extract<BacklogItem['state'], 'done' | 'failed' | 'parked'>
> = {
  completed: 'done',
  exhausted: 'failed',
  failed: 'failed',
  // An owner's cancel is a decision to stop, not a failure to retry (a YOLO redraft's cancel is not: see below).
  cancelled: 'parked',
};

/**
 * Mission side of `GoalRunnerConfig.onGoalEnded` (bound in `composeMissions`, Task 2.5c): settles
 * the backlog item whose goal ended, `in_goal` to `done` (completed), `failed` (exhausted, failed)
 * or `parked` (cancelled); a goal failed at its cost cap leaves the item `in_goal`, waiting for budget
 * (`settleBudgetStops`). It ignores any goal that is not a mission's: the item is found through
 * the UNIQUE `goal_id` and the goal's `origin` must be `mission:<the item's mission>`. The write is
 * `MissionStateMachine.settleBacklogForGoal`, the single writer; it moves only an `in_goal` item,
 * so a second call for the same goal writes nothing. It also settles the item's budget hold
 * (`goal-hold.ts`) with the goal's `costUsd`, or the whole hold when the cost is unknown; a hold
 * already settled is not touched again (`MissionBudget.settle` writes only a `held` one). A throw
 * reaches the goal runner, which logs and swallows it (goal-runner `createGoalEndedNotifier`).
 * Pinned by `act-backlog.test.ts` and `bridge-budget.test.ts`.
 */
export function createOnGoalEnded(
  deps: GoalEndedDeps,
): (
  goal: Pick<Goal, 'id' | 'origin' | 'costUsd'> & { errorText?: string | null },
  status: MissionGoalEndStatus,
  verificationLevel: VerificationLevel | null,
) => void {
  return (goal, status, verificationLevel) => {
    if (!goal.origin.startsWith('mission:')) return;
    const item = deps.store.findBacklogByGoalId(goal.id);
    if (item === null || goal.origin !== `mission:${item.missionId}`) return;
    const events = deps.store.listEvents(item.missionId);
    // A goal whose end is already recorded for this item is ending AGAIN (its item was linked to it again): the item
    // still settles, but no hold is charged, since a held hold now belongs to a later start, never to this goal (the
    // goal's own hold was settled at its first end). Pinned by `redraft-relink.test.ts`.
    const repeat = events.some((e) => {
      if (e.kind !== 'goal') return false;
      const p = payloadOf(e);
      return p.code === 'goal_ended' && p.goal_id === goal.id && p.item_id === item.id;
    });
    const holdOf = () => (repeat ? null : findGoalHold(deps.store, item.missionId, item.id));
    // A seed block never fails the item (G-MSN-WSFOLDER): back to `adopted`, the hold settled at what the goal
    // spent, no retry counted; the bridge waits 10 minutes (`SEED_RETRY_MS`). Pinned by `seed-requeue.test.ts`.
    // After `SEED_REQUEUE_CAP` requeues the block falls through to the normal failure below: the item is `failed`
    // with the error text kept, which `BlockedTracker` shows as `seed_parked` and `retryFailedItem` can retry.
    if (
      status === 'failed' &&
      SEED_BLOCK.test(goal.errorText ?? '') &&
      requeuesSinceRetry(events, item.id) < SEED_REQUEUE_CAP
    ) {
      const requeued = deps.machine.requeueAfterSeed(goal.id, {
        status,
        verificationLevel,
        extra: { error: goal.errorText },
      });
      const held = requeued === null ? null : holdOf();
      if (held !== null)
        deps.budget.settle(held.id, goal.costUsd ?? 0, missionActor(item.missionId));
      return;
    }
    // The mission's own YOLO redraft cancelled the goal (`checks_redraft`): not an owner's stop. Back to `adopted` for
    // a fresh goal (the bridge counts `redraftEnds` into its attempt), at most `REDRAFT_CAP` times; then the item
    // stops, parked with the reason (`checks_redraft_exhausted`), never an owner question. Pinned by
    // `redraft-requeue.test.ts`.
    const redraft = status === 'cancelled' ? redraftOf(events, goal.id) : undefined;
    if (redraft !== undefined) {
      // The earlier redrafts: other goals, so a repeat end of this one is not counted twice.
      const before = redraftEnds(events, item.id, goal.id);
      const again = before < REDRAFT_CAP;
      deps.machine.settleBacklogForGoal(goal.id, again ? 'adopted' : 'parked', {
        status,
        verificationLevel,
        extra: again
          ? {
              redrafted: true,
              why: `${redraftWhy(redraft.code, redraft.refused)}; retrying with a fresh goal`,
            }
          : { redraft_exhausted: true, why: redraftStopText(before + 1, redraft) },
      });
      const hold = holdOf();
      if (hold !== null) {
        deps.budget.settle(hold.id, goal.costUsd ?? hold.reservedUsd, missionActor(item.missionId));
      }
      return;
    }
    // A goal its cost cap stopped is no failure of the item: the item stays `in_goal` on it, a wait for budget that
    // `settleBudgetStops` (budget-stop.ts) tells and ends with a fresh goal. Only the hold settles here, at what the
    // goal spent. Pinned by `budget-stop-failed.test.ts`.
    if (status === 'failed' && (goal.errorText ?? '').startsWith(COST_CAP_TEXT_PREFIX)) {
      const hold = holdOf();
      if (hold !== null) {
        deps.budget.settle(hold.id, goal.costUsd ?? hold.reservedUsd, missionActor(item.missionId));
      }
      return;
    }
    // An exhausted goal's text says why verification never ran (e.g. the work was not committed). A goal whose
    // workspace could not be seeded (`mission_seed_failed`, e.g. `seed_folder_not_empty`) keeps its text too, so the
    // blocked reason can name the fix (`blockedCopy` `item_failed`).
    const kept =
      (status === 'exhausted' || status === 'failed') && goal.errorText
        ? status === 'failed' && !goal.errorText.includes('mission_seed_failed')
          ? {}
          : { error: goal.errorText }
        : {};
    deps.machine.settleBacklogForGoal(goal.id, OUTCOME[status], {
      status,
      verificationLevel,
      extra: kept,
    });
    const hold = holdOf();
    if (hold !== null) {
      deps.budget.settle(hold.id, goal.costUsd ?? hold.reservedUsd, missionActor(item.missionId));
    }
  };
}
