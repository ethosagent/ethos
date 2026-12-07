// GoalWorkspacePort (plan 07 D7, plan 08 Task 0.12): how a goal run tells the
// owner of its cloud workspace what the goal is doing, so the workspace can be
// prefetched when a run starts, parked when the goal stops, and given its
// retention when the goal ends. Wiring binds it to the sandbox lifecycle
// manager (packages/wiring/src/build-agent-loop.ts); absent, the runner
// behaves exactly as before.
//
// A port failure never fails the goal: every call goes through
// `GoalWorkspaceHooks`, which logs and swallows a throw or a rejection. Pinned
// by `__tests__/workspace-port.test.ts`.

import type { Goal, GoalStatus, GoalStore, Logger } from '@ethosagent/types';
import { createGoalEndedNotifier, type OnGoalEnded } from './ended';

export type { GoalTerminalStatus, OnGoalEnded } from './ended';

export type GoalParkReason = 'clarification' | 'budget' | 'watcher' | 'cancelled' | 'shutdown';
export type GoalEndedStatus = 'completed' | 'exhausted' | 'failed';

export interface GoalWorkspacePort {
  /** After a run claims (startGoal) or resumes a goal; `lease` is that run's lease. */
  prefetch(goalId: string, lease: string): void | Promise<void>;
  parked(goalId: string, reason: GoalParkReason): void | Promise<void>;
  ended(goalId: string, status: GoalEndedStatus): void | Promise<void>;
  /** A goal recoverOrphans marked interrupted. */
  interrupted(goalId: string): void | Promise<void>;
  /** USD of compute spent on the goal's workspace so far (plan 07 D14); absent = 0. */
  computeCostUsd?(goalId: string): number;
  /** Seconds the goal's workspace was active so far (plan 07 D14); absent = 0. */
  activeSeconds?(goalId: string): number;
}

/** The `errorText` the runner writes when the cost ceiling stops a run. */
export const BUDGET_LIMIT_PREFIX = 'Budget limit reached';

/**
 * The port call a status write owes, or `null`. `shuttingDown` marks an
 * `interrupted` written by `shutdown()`; a budget stop is the `interrupted`
 * whose text starts with {@link BUDGET_LIMIT_PREFIX}. Pure.
 */
export function workspaceEventFor(
  status: GoalStatus,
  ctx: { errorText?: string | null; shuttingDown: boolean },
): { parked: GoalParkReason } | { ended: GoalEndedStatus } | null {
  switch (status) {
    case 'completed':
    case 'exhausted':
    case 'failed':
      return { ended: status };
    case 'needs_clarification':
      return { parked: 'clarification' };
    case 'cancelled':
      return { parked: 'cancelled' };
    case 'interrupted':
      if (ctx.shuttingDown) return { parked: 'shutdown' };
      if (ctx.errorText?.startsWith(BUDGET_LIMIT_PREFIX)) return { parked: 'budget' };
      return null;
    default:
      return null;
  }
}

/** A goal's combined spend: LLM plus workspace compute. */
export interface GoalSpend {
  llmUsd: number;
  computeUsd: number;
  totalUsd: number;
}

const ATTEMPT_END_STATUSES: ReadonlySet<GoalStatus> = new Set([
  'judging',
  'needs_clarification',
  'failed',
  'exhausted',
  'completed',
  'interrupted',
  'cancelled',
]);

const TERMINAL_STATUSES: ReadonlySet<GoalStatus> = new Set([
  'completed',
  'failed',
  'exhausted',
  'cancelled',
]);

function money(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** Wraps the optional port: every call is logged-and-swallowed, and pending calls can be awaited. */
export class GoalWorkspaceHooks {
  private readonly pending = new Set<Promise<void>>();
  /** Last sandbox usage written per goal, so an unchanged total is not written twice. */
  private readonly lastUsage = new Map<string, string>();
  /** `GoalRunnerConfig.onGoalEnded`, contained (./ended). Absent when the host set none. */
  private readonly ended: ReturnType<typeof createGoalEndedNotifier>;

  private readonly port: GoalWorkspacePort | undefined;
  private readonly logger: Logger | undefined;

  /** `config` is the runner's config: its `workspace`, `logger` and `onGoalEnded`. */
  constructor(
    config: { workspace?: GoalWorkspacePort; logger?: Logger; onGoalEnded?: OnGoalEnded },
    private readonly events?: Pick<GoalStore, 'appendEvent' | 'get'>,
  ) {
    this.port = config.workspace;
    this.logger = config.logger;
    this.ended =
      events &&
      createGoalEndedNotifier({
        store: events,
        onGoalEnded: config.onGoalEnded,
        logger: config.logger,
      });
  }

  prefetch(goalId: string, lease: string): void {
    this.call('prefetch', goalId, (p) => p.prefetch(goalId, lease));
  }

  parked(goalId: string, reason: GoalParkReason): void {
    if (reason === 'cancelled') this.ended?.(goalId, 'cancelled');
    this.call('parked', goalId, (p) => p.parked(goalId, reason));
  }

  interrupted(goalIds: readonly string[]): void {
    for (const goalId of goalIds) this.call('interrupted', goalId, (p) => p.interrupted(goalId));
  }

  /** After a status write applied: the parked/ended call it owes, if any. */
  statusWritten(
    goalId: string,
    status: GoalStatus,
    errorText: string | null | undefined,
    shuttingDown: boolean,
  ): void {
    if (ATTEMPT_END_STATUSES.has(status)) this.recordUsage(goalId);
    // A terminal goal writes no more usage; drop its stamp so the map stays bounded.
    if (TERMINAL_STATUSES.has(status)) this.lastUsage.delete(goalId);
    const ev = workspaceEventFor(status, { errorText, shuttingDown });
    if (!ev) return;
    if ('ended' in ev) {
      this.ended?.(goalId, ev.ended);
      this.call('ended', goalId, (p) => p.ended(goalId, ev.ended));
    } else this.parked(goalId, ev.parked);
  }

  /**
   * One `usage` event `{ source: 'sandbox', activeSeconds, costUsd }` (cumulative to date) when the
   * port reports spend that differs from the last one written. Read before the port's
   * `ended`/`interrupted` call so a destroyed box still reports. Pinned by
   * `__tests__/workspace-port-usage.test.ts`.
   */
  private recordUsage(goalId: string): void {
    const port = this.port;
    if (!port || !this.events) return;
    try {
      const costUsd = port.computeCostUsd?.(goalId) ?? 0;
      const activeSeconds = port.activeSeconds?.(goalId) ?? 0;
      if (costUsd <= 0 && activeSeconds <= 0) return;
      const stamp = `${costUsd}|${activeSeconds}`;
      if (this.lastUsage.get(goalId) === stamp) return;
      this.events.appendEvent(goalId, 'usage', { source: 'sandbox', activeSeconds, costUsd });
      this.lastUsage.set(goalId, stamp);
    } catch (err) {
      this.logger?.warn('goal workspace: sandbox usage event failed; the goal continues', {
        goalId,
        error: String(err),
      });
    }
  }

  /** LLM spend plus the workspace's compute spend (a throwing port counts compute as 0). */
  spend(goalId: string, llmUsd: number): GoalSpend {
    let computeUsd = 0;
    try {
      computeUsd = this.port?.computeCostUsd?.(goalId) ?? 0;
    } catch (err) {
      this.logger?.warn('goal workspace: computeCostUsd threw; counting compute as $0', {
        goalId,
        error: String(err),
      });
    }
    return { llmUsd, computeUsd, totalUsd: llmUsd + computeUsd };
  }

  /** True when the goal's combined spend exceeds its `maxCostUsd`. */
  overBudget(goal: Pick<Goal, 'id' | 'maxCostUsd'>, llmUsd: number): boolean {
    return goal.maxCostUsd != null && this.spend(goal.id, llmUsd).totalUsd > goal.maxCostUsd;
  }

  /** The `errorText` of a budget stop, naming both parts when compute was spent. */
  budgetText(goal: Pick<Goal, 'id' | 'maxCostUsd'>, llmUsd: number): string {
    const s = this.spend(goal.id, llmUsd);
    const max = goal.maxCostUsd ?? 0;
    if (!this.port?.computeCostUsd) return `${BUDGET_LIMIT_PREFIX} (${money(max)})`;
    return `${BUDGET_LIMIT_PREFIX}: LLM ${money(s.llmUsd)} + compute ${money(s.computeUsd)} = ${money(s.totalUsd)} > max ${money(max)}`;
  }

  /** Wait for every pending port call, at most `boundMs`. */
  async settle(boundMs = 60_000): Promise<void> {
    if (this.pending.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((r) => {
      timer = setTimeout(r, boundMs);
      timer.unref?.();
    });
    await Promise.race([Promise.all([...this.pending]), bound]);
    if (timer) clearTimeout(timer);
  }

  private call(
    what: string,
    goalId: string,
    fn: (port: GoalWorkspacePort) => void | Promise<void>,
  ): void {
    const port = this.port;
    if (!port) return;
    const fail = (err: unknown) =>
      this.logger?.warn(`goal workspace: ${what} failed; the goal continues`, {
        goalId,
        error: String(err),
      });
    let result: void | Promise<void>;
    try {
      result = fn(port);
    } catch (err) {
      fail(err);
      return;
    }
    if (!result) return;
    const tracked: Promise<void> = Promise.resolve(result)
      .catch(fail)
      .finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }
}
