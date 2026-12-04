// SandboxOrphanReaper (plan 07 D16, plan 08 S10/S11): at start (or after
// `firstSweepMs`) and every 15 minutes, through the manager only:
//   1. a box tagged with this deployment that has no ledger row, older than
//      the grace (1 h), is destroyed — a box tagged for another deployment is
//      never touched (`listRemote` filters by `ethos.deployment`);
//   2. a ledger row whose box is gone becomes `lost` (`workspace_lost`);
//   3. a running row whose holder heartbeat is stale and whose work is not
//      active is hibernated;
//   4. a row past `retain_until` is destroyed;
//   5. expired seed snapshot rows are forgotten (the port has no
//      snapshot-delete method; the provider's `snapshotTtlMs` removes the
//      image).
// `dryRun` computes the plan with one read-only `list` call and changes
// nothing. Pinned by `__tests__/orphan-reaper.test.ts` and the contract kit's
// `orphan-reap-own-only` case.

import type { Logger, SandboxHandle } from '@ethosagent/types';
import type { SeedSnapshotRow } from './ledger-port';
import type { SandboxLifecycleManager } from './manager';

export interface OrphanSweepPlan {
  destroyOrphans: SandboxHandle[];
  markLost: string[];
  hibernateStale: string[];
  destroyRetained: string[];
  deleteSeedSnapshots: SeedSnapshotRow[];
}

export interface SandboxOrphanReaperOptions {
  manager: SandboxLifecycleManager;
  clock?: () => number;
  graceMs?: number;
  /** Work still active for this key (a goal the runner is executing). */
  isActive?: (key: string) => boolean;
  intervalMs?: number;
  /** Delay before the first sweep (unref'd); 0, the default, sweeps at `start()`. */
  firstSweepMs?: number;
  logger?: Logger;
}

export class SandboxOrphanReaper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly clock: () => number;

  constructor(private readonly opts: SandboxOrphanReaperOptions) {
    this.clock = opts.clock ?? Date.now;
  }

  /** Sweep after `firstSweepMs` (default now), then every `intervalMs` (default 15 min), unref'd. */
  start(): void {
    if (this.timer) return;
    const run = () =>
      this.sweep().catch((err: unknown) =>
        this.opts.logger?.warn('sandbox orphan reaper: sweep failed', { error: String(err) }),
      );
    const begin = () => {
      void run();
      this.timer = setInterval(run, this.opts.intervalMs ?? 15 * 60_000);
      this.timer.unref?.();
    };
    const delay = this.opts.firstSweepMs ?? 0;
    if (delay <= 0) {
      begin();
      return;
    }
    this.timer = setTimeout(begin, delay);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async sweep(options: { dryRun?: boolean } = {}): Promise<OrphanSweepPlan> {
    const { manager } = this.opts;
    const now = this.clock();
    const grace = this.opts.graceMs ?? 3_600_000;
    const remote = await manager.listRemote();
    const remoteIds = new Set(remote.map((b) => b.handle.providerId));

    const plan: OrphanSweepPlan = {
      destroyOrphans: remote
        .filter((b) => !manager.ownerOf(b.handle.providerId) && now - b.createdAt >= grace)
        .map((b) => b.handle),
      markLost: [],
      hibernateStale: [],
      destroyRetained: [],
      deleteSeedSnapshots: manager.expiredSeedSnapshots(now),
    };
    const sameIdentity = manager.capabilities.resumeIdentity === 'same';
    for (const row of manager.rows(['running', 'hibernated'])) {
      const id = row.providerSandboxId;
      const gone = id !== null && !remoteIds.has(id) && (row.state === 'running' || sameIdentity);
      if (gone) {
        plan.markLost.push(row.workspaceKey);
        continue;
      }
      if (
        row.state === 'running' &&
        manager.holderStale(row, now) &&
        manager.inFlightCount(row.workspaceKey) === 0 &&
        !this.opts.isActive?.(row.workspaceKey)
      ) {
        plan.hibernateStale.push(row.workspaceKey);
      }
    }
    const lost = new Set(plan.markLost);
    plan.destroyRetained = manager
      .dueForDestroy(now)
      .map((r) => r.workspaceKey)
      .filter((k) => !lost.has(k));

    if (options.dryRun) return plan;

    for (const handle of plan.destroyOrphans) await manager.destroyRemote(handle, 'orphan');
    for (const key of plan.markLost) manager.markLost(key, 'gone');
    for (const key of plan.hibernateStale) await manager.hibernate(key, 'stale-holder');
    for (const key of plan.destroyRetained) await manager.destroy(key, 'retention');
    for (const row of plan.deleteSeedSnapshots) await manager.forgetSeedSnapshot(row);
    return plan;
  }
}
