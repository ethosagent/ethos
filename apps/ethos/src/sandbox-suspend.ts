// Cloud sandboxes and host suspend (plan 07 Task 6.3, plan 08 Task 0.13).
//
//   - The process's sandbox runtimes: every loop `createAgentLoop` builds
//     (./wiring.ts) registers its `CreateAgentLoopResult.sandbox` here and
//     drops it on dispose, so the two hooks below see every live manager
//     without a handle threaded through serve/gateway/boot.
//   - `HibernateBeforeSuspendPauseLifecycle`: before the host is told it may
//     suspend, every held box is hibernated (bounded at 60 s), and the inner
//     signal is sent even if that times out or throws. A suspended host can
//     no longer stop a running box, so a box left running would bill for the
//     whole suspend. Composed in `createPauseLifecycle` (./pause-lifecycle.ts).
//   - `sandboxTransitionsSource()`: the idle watcher's `sandbox-transitions`
//     BusySource, busy only while a create/restore/hibernate/destroy is in
//     flight. Registered by `buildServeBusySources` (./wiring.ts) and
//     `buildGatewayBusySources` (./commands/gateway.ts).
// Pinned by `__tests__/sandbox-suspend.test.ts` and idle-watcher-wiring.test.ts.

import type { BusySource } from '@ethosagent/idle-watcher';
import type { PauseLifecycle, PauseOffset } from '@ethosagent/types';
import type { SandboxRuntime } from '@ethosagent/wiring';

/** What this module needs of a runtime (a structural slice of `SandboxRuntime`). */
export type SuspendableSandbox = Pick<SandboxRuntime, 'managers' | 'transitioning'>;

const runtimes = new Set<SuspendableSandbox>();

/** Track a loop's runtime for the suspend hook and the busy source; returns the release. */
export function trackProcessSandbox(rt: SuspendableSandbox): () => void {
  runtimes.add(rt);
  return () => {
    runtimes.delete(rt);
  };
}

/** The runtimes currently tracked (tests and the decorator). */
export function processSandboxes(): SuspendableSandbox[] {
  return [...runtimes];
}

export const SUSPEND_HIBERNATE_BUDGET_MS = 60_000;

/**
 * Hibernate every held box, then signal the inner lifecycle. Exactly the two
 * frozen `PauseLifecycle` methods plus pass-through of the managed extras
 * (`stop`, `onResume`, `hostSignalAvailable`) the inner one may carry.
 */
export class HibernateBeforeSuspendPauseLifecycle implements PauseLifecycle {
  readonly stop?: () => void;
  readonly onResume?: (handler: (pauseDurationMs: number) => void) => () => void;
  readonly hostSignalAvailable?: boolean;

  constructor(
    private readonly inner: PauseLifecycle & {
      stop?(): void;
      onResume?(handler: (pauseDurationMs: number) => void): () => void;
      hostSignalAvailable?: boolean;
    },
    private readonly sandboxes: () => SuspendableSandbox[] = processSandboxes,
    private readonly budgetMs = SUSPEND_HIBERNATE_BUDGET_MS,
    private readonly onError: (err: unknown) => void = () => undefined,
  ) {
    if (inner.stop) this.stop = () => inner.stop?.();
    if (inner.onResume) this.onResume = (h) => inner.onResume?.(h) ?? (() => undefined);
    if (inner.hostSignalAvailable !== undefined) {
      this.hostSignalAvailable = inner.hostSignalAvailable;
    }
  }

  readPauseOffset(): Promise<PauseOffset | null> {
    return this.inner.readPauseOffset();
  }

  async signalReadyToSuspend(): Promise<void> {
    const managers = this.sandboxes().flatMap((rt) => rt.managers());
    if (managers.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const budget = new Promise<void>((r) => {
        timer = setTimeout(r, this.budgetMs);
        timer.unref?.();
      });
      const all = Promise.all(
        managers.map((m) => m.hibernateAll('host-suspend', this.budgetMs)),
      ).catch((err: unknown) => this.onError(err));
      await Promise.race([all, budget]);
      if (timer) clearTimeout(timer);
    }
    return this.inner.signalReadyToSuspend();
  }
}

/** `sandbox-transitions`: busy while any tracked manager has a lifecycle step in flight. */
export function sandboxTransitionsSource(
  sandboxes: () => SuspendableSandbox[] = processSandboxes,
): BusySource {
  return {
    name: 'sandbox-transitions',
    checkBusy: () =>
      Promise.resolve({
        busy: sandboxes().some((rt) => rt.transitioning()),
        reason: 'a cloud sandbox is being created, restored, hibernated or destroyed',
      }),
  };
}
