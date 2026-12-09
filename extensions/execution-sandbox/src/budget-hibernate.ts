import type { Logger } from '@ethosagent/types';
import { errText, SandboxBudgetError } from './errors';

const DEFAULT_WATCH_MS = 60_000;

export interface BudgetHibernateDeps {
  /** `stillOver` is asked after the lane drained; false drops the hibernate (the cap was raised). */
  hibernate(
    key: string,
    reason: string,
    holder?: string,
    stillOver?: () => boolean,
  ): Promise<boolean>;
  destroy(key: string, reason: string, holder?: string): Promise<boolean>;
  /** The cap and the spend when the key is over `execution.sandbox.maxCostUsd`, else `null`. */
  over(key: string): { cap: number; spent: number } | null;
  /** Execs in flight on the key. */
  inFlight(key: string): number;
  /** Is the key's box `running` now? */
  running(key: string): boolean;
  logger?: Logger | undefined;
  /** Timer period for a key with an exec in flight; default 60 s. */
  watchMs?: number | undefined;
}

/**
 * What an over-budget exec does to its box. Idle: hibernate now and await it. An exec in flight (a
 * long ACP relay exec): `hibernate` drains it, and it may be waiting on THIS exec's write, so
 * awaiting would deadlock. Queue the hibernate, unawaited, once. Repeated refused execs queue one.
 * A hibernate that returns false while the key is still over the cap and its box still runs
 * (a provider that cannot hibernate) destroys the box: nothing else stops the spend. A queued
 * hibernate is dropped when the cap was raised before it ran (`stillOver`). A key with an exec in
 * flight is also checked on an unref'd timer, so a long exec nobody writes to still queues it.
 * `teardown` execs (the relay cleanup that kills the agent) skip the cap.
 * Pinned by `manager-budget-inflight.test.ts` and `manager-budget-teardown.test.ts`.
 */
export class BudgetHibernate {
  private readonly queued = new Set<string>();
  private readonly watched = new Map<string, ReturnType<typeof setInterval>>();

  constructor(private readonly deps: BudgetHibernateDeps) {}

  /** Throws `SandboxBudgetError` after acting when the key is over the cap; no-op for a teardown. */
  async enforce(key: string, holder: string | undefined, teardown: boolean): Promise<void> {
    if (teardown) return;
    const over = this.deps.over(key);
    if (over === null) return;
    await this.onOverBudget(key, holder);
    throw new SandboxBudgetError(key, over.cap, over.spent);
  }

  /** Start the timer check for a key that just began an exec; it stops itself when none is in flight. */
  watch(key: string, holder: string | undefined): void {
    if (this.watched.has(key)) return;
    const timer = setInterval(() => {
      if (this.deps.inFlight(key) === 0) {
        clearInterval(timer);
        this.watched.delete(key);
      } else if (this.deps.over(key) !== null) {
        void this.onOverBudget(key, holder);
      }
    }, this.deps.watchMs ?? DEFAULT_WATCH_MS);
    timer.unref?.();
    this.watched.set(key, timer);
  }

  private async onOverBudget(key: string, holder: string | undefined): Promise<void> {
    if (this.deps.inFlight(key) === 0) {
      await this.run(key, holder).catch((err: unknown) => this.warn(key, err));
      return;
    }
    if (this.queued.has(key)) return;
    this.queued.add(key);
    this.run(key, holder)
      .catch((err: unknown) => this.warn(key, err))
      .finally(() => this.queued.delete(key));
  }

  private async run(key: string, holder: string | undefined): Promise<void> {
    const stillOver = (): boolean => this.deps.over(key) !== null;
    if (await this.deps.hibernate(key, 'budget', holder, stillOver)) return;
    if (!stillOver() || !this.deps.running(key)) return;
    await this.deps.destroy(key, 'budget', holder);
  }

  private warn(key: string, err: unknown): void {
    this.deps.logger?.warn('sandbox: budget hibernate failed', { key, error: errText(err) });
  }
}
