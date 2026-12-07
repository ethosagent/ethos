import type { Logger } from '@ethosagent/types';
import { errText } from './errors';

/**
 * What an over-budget exec does to its box. Idle: hibernate now and await it. An exec in flight (a
 * long ACP relay exec): `hibernate` drains it, and it may be waiting on THIS exec's write, so
 * awaiting would deadlock. Queue the hibernate, unawaited, once. Repeated refused execs queue one.
 * Pinned by `manager-budget-inflight.test.ts`.
 */
export class BudgetHibernate {
  private readonly queued = new Set<string>();

  constructor(
    private readonly hibernate: (key: string, reason: string, holder?: string) => Promise<boolean>,
    private readonly logger?: Logger,
  ) {}

  async onOverBudget(key: string, holder: string | undefined, inFlight: number): Promise<void> {
    if (inFlight === 0) {
      await this.hibernate(key, 'budget', holder);
      return;
    }
    if (this.queued.has(key)) return;
    this.queued.add(key);
    this.hibernate(key, 'budget', holder)
      .catch((err: unknown) => {
        this.logger?.warn('sandbox: budget hibernate failed', { key, error: errText(err) });
      })
      .finally(() => this.queued.delete(key));
  }
}
