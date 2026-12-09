// A mission goal the goal runner stopped at its cost cap, either way the runner ends one (`isCapStop`): `interrupted`
// with an errorText that starts "Budget limit reached" (the in-attempt check), or `failed` with "Stopped at the goal's
// cost cap" (the cap counting earlier attempts, `COST_CAP_TEXT_PREFIX`). Mission-runner never imports goal-runner, so
// `mission-cost-cap.test.ts` in wiring pins that both match. The item stays `in_goal` on the stopped goal
// (`createOnGoalEnded` leaves a failed cap stop to this file), so the version reads it as waiting, never dead. Each
// `ActBridge.run` calls `settleBudgetStops` before any failed item is diagnosed: it tells the stop once (a `goal`
// event `goal_budget_stopped`, which the feed and the blocked reason read) and, once the budget can pay for a bigger
// cap than the goal had, sends the item back to `adopted` for a fresh goal (a day reset, a raised machine limit or a
// raised `grant.spend.*`). That end is no failed attempt: no `retry` decision and no diagnosis is written, and
// `budgetRequeues` only keeps the next goal from deduping to this one. An item a failed cap stop failed before this
// (diagnosed `goal_budget`) is restored to `in_goal` first (`MissionStateMachine.restoreBudgetStop`). Pinned by
// `__tests__/budget-stop.test.ts` and `budget-stop-failed.test.ts`. Limitation: an interrupted goal stays
// `interrupted` in the goal store (an owner can still resume it by hand, with its old cap); the item no longer
// belongs to it.

import type {
  BacklogItem,
  Mission,
  MissionCharter,
  MissionEvent,
  MissionStoreNoUpdate,
  VerificationLevel,
} from '@ethosagent/types';
import { missionActor } from '../actor';
import { payloadOf } from '../event-payload';
import type { MissionStateMachine } from '../state-machine';
import type { MissionAudit } from '../tell/audit';
import { budgetStopCopy } from '../tell/budget-copy';
import { oneLine } from '../think/model-text';
import type { ActBridgeDeps, ActBridgeResult } from './bridge';
import type { MissionBudget } from './budget';
import { type DiagnoseDeps, verdictGaps } from './diagnose-item';
import { COST_CAP_TEXT_PREFIX, type EndedGoalRow } from './goal-ended';
import { findGoalHold, goalWantUsd } from './goal-hold';

/** The longest verdict gap a budget-stop `goal_ended` keeps. */
const STOP_GAP_MAX = 400;

/** The start of the goal runner's budget-stop `errorText`. */
export const BUDGET_LIMIT_TEXT_PREFIX = 'Budget limit reached';

/** A fresh goal only pays when its cap is at least this much over the stopped one's (else it stops at the same spot). */
export const BUDGET_STOP_GAIN_USD = 1;

/** The limit that held the goal's cap down: the goal's own (`usd_per_goal`), or the budget limit that was left. */
export type BudgetBound = 'per_goal' | 'day' | 'total' | 'one_off' | 'global_day';

/** A stopped goal still waiting for budget (`ActBridgeResult.budgetStopped`). */
export interface BudgetStop {
  itemId: string;
  title: string;
  goalId: string;
  bound: BudgetBound;
  spentUsd: number;
  capUsd: number;
  /** What a fresh goal for the item would be capped at without a budget limit. */
  wantUsd: number;
}

const money = (n: number): string => `$${Number(n.toFixed(2))}`;

/**
 * The spend and cap the runner wrote: `... = $5.99 > max $5.96`, `Budget limit reached ($6.00)` (cap only), or
 * `Stopped at the goal's cost cap: spent $7.84 of $7.71.`
 */
export function parseBudgetStop(
  text: string | null | undefined,
): { spentUsd?: number; capUsd: number } | undefined {
  if (text?.startsWith(COST_CAP_TEXT_PREFIX)) {
    const m = /spent \$(\d+(?:\.\d+)?) of \$(\d+(?:\.\d+)?)/.exec(text);
    return m?.[1] === undefined || m[2] === undefined
      ? undefined
      : { spentUsd: Number(m[1]), capUsd: Number(m[2]) };
  }
  if (!text?.startsWith(BUDGET_LIMIT_TEXT_PREFIX)) return undefined;
  const full = /= \$([\d.]+) > max \$([\d.]+)/.exec(text);
  if (full?.[1] !== undefined && full[2] !== undefined) {
    return { spentUsd: Number(full[1]), capUsd: Number(full[2]) };
  }
  const cap = /\(\$([\d.]+)\)/.exec(text)?.[1];
  return cap === undefined ? undefined : { capUsd: Number(cap) };
}

/** The one line the item's row reads for a goal stopped at its cap (`goalPhaseOf`). */
export function budgetStopReason(text: string | null | undefined): string | undefined {
  const p = parseBudgetStop(text);
  if (p === undefined) return undefined;
  const spent = p.spentUsd === undefined ? '' : `${money(p.spentUsd)} of `;
  return `the goal stopped at its cost cap (${spent}${money(p.capUsd)}); the item starts again with a fresh goal once the budget allows`;
}

/** `budgetStopCopy`'s detail, and the blocked reason's: `<title>\n<bound>\n<spent>\n<cap>\n<estimate>`. */
export const budgetStopDetail = (s: Omit<BudgetStop, 'goalId' | 'itemId'> & Partial<BudgetStop>) =>
  [s.title, s.bound, s.spentUsd, s.capUsd, s.wantUsd].join('\n');

/** Item ends of this goal that were budget stops: each makes the next start a new goal for the port. */
export function budgetRequeues(events: readonly MissionEvent[], itemId: string): number {
  return events.filter((e) => {
    if (e.kind !== 'goal') return false;
    const p = payloadOf(e);
    return p.code === 'goal_ended' && p.item_id === itemId && p.budget_stop === true;
  }).length;
}

/** A goal the runner stopped at its cost cap: `interrupted` "Budget limit reached", or `failed` at its cost cap. */
export function isCapStop(row: EndedGoalRow | null | undefined): boolean {
  const text = row?.errorText ?? '';
  return (
    (row?.status === 'interrupted' && text.startsWith(BUDGET_LIMIT_TEXT_PREFIX)) ||
    (row?.status === 'failed' && text.startsWith(COST_CAP_TEXT_PREFIX))
  );
}

export interface BudgetStopDeps {
  store: Pick<MissionStoreNoUpdate, 'listBacklog' | 'listEvents' | 'listReservations'>;
  audit: Pick<MissionAudit, 'append'>;
  machine: Pick<MissionStateMachine, 'settleBacklogForGoal'> &
    Partial<Pick<MissionStateMachine, 'restoreBudgetStop'>>;
  budget: Pick<MissionBudget, 'roomLimit' | 'settle'>;
  goalWorkOf: (goalId: string) => EndedGoalRow | null | undefined;
  /** The cap a fresh goal for `item` would be sized from (`ActBridge`: the estimate, a verify item's lower one). */
  wantOf: (item: BacklogItem) => number;
  /**
   * The goal reads a diagnosis uses (`verdictGaps`): the stopped goal's last verdict gaps and attempt count go on its
   * `goal_ended` event, so the next goal's brief carries them (`previousAttemptOf`). Absent: the event carries neither.
   */
  diagnose?: Pick<DiagnoseDeps, 'reads' | 'redactPatterns'>;
}

/**
 * For every `in_goal` item whose goal the runner stopped at its cost cap (`isCapStop`): tell it once, and send the
 * item back to `adopted` (a held hold settled at the goal's spend) when `min(estimate, budget left)` is at least
 * `BUDGET_STOP_GAIN_USD` over the stopped cap. Returns the stops still waiting. The bound is read now: `per_goal` when
 * the goal's cap was the estimate itself (the budget was no tighter by `BUDGET_STOP_GAIN_USD` or more), else the
 * limit `roomLimit` names (the mission's day, the machine's day, the total or one spend). First, a `failed` item still
 * linked to a goal that failed at its cost cap (failed so before these stops waited) is restored to `in_goal`.
 */
export async function settleBudgetStops(
  deps: BudgetStopDeps,
  missionId: string,
): Promise<BudgetStop[]> {
  const waiting: BudgetStop[] = [];
  for (const item of deps.store.listBacklog(missionId, 'failed')) {
    const row = item.goalId === null ? null : deps.goalWorkOf(item.goalId);
    if (item.goalId === null || row?.status !== 'failed' || !isCapStop(row)) continue;
    deps.machine.restoreBudgetStop?.(
      item.goalId,
      'its goal stopped at its cost cap, which is a wait for budget, not a failure',
    );
  }
  const items = deps.store.listBacklog(missionId, 'in_goal').filter((i) => i.goalId !== null);
  if (items.length === 0) return waiting;
  const events = deps.store.listEvents(missionId);
  for (const item of items) {
    const goalId = item.goalId;
    const row = goalId === null ? null : deps.goalWorkOf(goalId);
    if (goalId === null || row == null || !isCapStop(row)) continue;
    const parsed = parseBudgetStop(row.errorText);
    if (parsed === undefined) continue;
    const capUsd = row.maxCostUsd ?? parsed.capUsd;
    const spentUsd = parsed.spentUsd ?? row.costUsd ?? capUsd;
    const wantUsd = deps.wantOf(item);
    const room = await deps.budget.roomLimit(missionId);
    const stop: BudgetStop = {
      itemId: item.id,
      title: item.title,
      goalId,
      bound: wantUsd - capUsd >= BUDGET_STOP_GAIN_USD ? room.limit : 'per_goal',
      spentUsd,
      capUsd,
      wantUsd,
    };
    const { sentence, fix } = budgetStopCopy(budgetStopDetail(stop));
    const told = events.some((e) => {
      const p = e.kind === 'goal' ? payloadOf(e) : undefined;
      return p?.code === 'goal_budget_stopped' && p.goal_id === goalId;
    });
    if (!told) {
      deps.audit.append({
        missionId,
        kind: 'goal',
        actor: 'system',
        refStore: 'goals',
        refId: goalId,
        payload: {
          code: 'goal_budget_stopped',
          item_id: item.id,
          goal_id: goalId,
          bound: stop.bound,
          spent_usd: spentUsd,
          cap_usd: capUsd,
          sentence,
          fix,
        },
      });
    }
    if (Math.min(wantUsd, room.usd) < capUsd + BUDGET_STOP_GAIN_USD) {
      waiting.push(stop);
      continue;
    }
    const hold = findGoalHold(deps.store, missionId, item.id);
    // Clipped again: the event's `extra` is capped at 4096 bytes by the state machine (`MAX_EXTRA_BYTES`).
    const gaps = (deps.diagnose === undefined ? [] : verdictGaps(deps.diagnose, goalId)).map((g) =>
      oneLine(g, STOP_GAP_MAX),
    );
    const attempt = deps.diagnose?.reads.attempts?.(goalId).length ?? 0;
    const moved = deps.machine.settleBacklogForGoal(goalId, 'adopted', {
      status: row.status ?? 'interrupted',
      verificationLevel: (row.verificationLevel ?? null) as VerificationLevel | null,
      extra: {
        budget_stop: true,
        ...(gaps.length > 0 ? { gaps } : {}),
        ...(attempt > 0 ? { attempt } : {}),
        error: row.errorText,
        why: `its goal stopped at its cost cap (${money(spentUsd)} of ${money(capUsd)}) and the budget allows more now; retrying with a fresh goal`,
      },
    });
    if (moved !== null && hold !== null) {
      deps.budget.settle(hold.id, row.costUsd ?? spentUsd, missionActor(missionId));
    }
  }
  return waiting;
}

/** What the goal starts saw of the budget (`BlockedFacts.budget`): a refused hold and a stopped goal, each when there is one. */
export const budgetFactsOf = (ran: Pick<ActBridgeResult, 'budgetRefused' | 'budgetStopped'>) => ({
  ...(ran.budgetRefused === undefined ? {} : { refused: ran.budgetRefused }),
  ...(ran.budgetStopped === undefined ? {} : { stopped: ran.budgetStopped }),
});

/** `settleBudgetStops` for the bridge's own deps: the first stop still waiting. A bridge without the ports does nothing. */
export async function budgetStopsOf(
  deps: Pick<
    ActBridgeDeps,
    'store' | 'audit' | 'machine' | 'budget' | 'goalWorkOf' | 'estimateUsd' | 'diagnose'
  >,
  mission: Pick<Mission, 'id'>,
  charter: MissionCharter,
): Promise<BudgetStop | undefined> {
  const { goalWorkOf, machine, budget, estimateUsd } = deps;
  const { settleBacklogForGoal, restoreBudgetStop } = machine;
  const { roomLimit, settle } = budget;
  if (!goalWorkOf || !settleBacklogForGoal || !roomLimit || !settle) return undefined;
  const waiting = await settleBudgetStops(
    {
      store: deps.store,
      audit: deps.audit,
      machine: {
        settleBacklogForGoal: settleBacklogForGoal.bind(machine),
        ...(restoreBudgetStop ? { restoreBudgetStop: restoreBudgetStop.bind(machine) } : {}),
      },
      budget: { roomLimit: roomLimit.bind(budget), settle: settle.bind(budget) },
      goalWorkOf,
      diagnose: deps.diagnose,
      wantOf: (item) => goalWantUsd(item, estimateUsd(item, charter)),
    },
    mission.id,
  );
  return waiting[0];
}
