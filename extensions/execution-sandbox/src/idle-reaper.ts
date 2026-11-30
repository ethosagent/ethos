// SandboxIdleReaper (plan 07 D9, plan 08 D9/S15): every 60 s, hibernate a
// running workspace that has had no exec in flight for `idleMinutes` (the
// resolved policy: `resolveSandbox` defaults it, `buildSandbox` clamps it to
// 2-120). "Idle" uses the same streak helpers as the process idle watcher
// (`advanceStreak` / `streakSatisfied`, @ethosagent/idle-watcher). A pinned workspace is never hibernated, and a
// sample that throws counts as busy (fail-awake). The policy is read through
// a getter on every sample, so a Settings save applies on the next tick.
// It hibernates only through the manager. Pinned by `__tests__/idle-reaper.test.ts`.

import {
  advanceStreak,
  type IdleStreak,
  NO_STREAK,
  streakSatisfied,
} from '@ethosagent/idle-watcher';
import type { Logger } from '@ethosagent/types';
import type { SandboxLifecycleManager } from './manager';

export interface IdlePolicy {
  idleMinutes: number;
}

export interface SandboxIdleReaperOptions {
  manager: SandboxLifecycleManager;
  clock?: () => number;
  /** The resolved policy, defaults and bounds already applied. */
  policy: () => IdlePolicy;
  /** Extra busy probe (e.g. a turn is running); throwing counts as busy. */
  isBusy?: (key: string) => boolean;
  intervalMs?: number;
  logger?: Logger;
}

export class SandboxIdleReaper {
  private readonly streaks = new Map<string, IdleStreak>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly clock: () => number;

  constructor(private readonly opts: SandboxIdleReaperOptions) {
    this.clock = opts.clock ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.sample().catch((err: unknown) =>
        this.opts.logger?.warn('sandbox idle reaper: sample failed', { error: String(err) }),
      );
    }, this.opts.intervalMs ?? 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass; returns the keys it hibernated. */
  async sample(): Promise<string[]> {
    const { manager } = this.opts;
    const now = this.clock();
    const idleMs = this.opts.policy().idleMinutes * 60_000;
    const running = manager.rows(['running']);
    const live = new Set(running.map((r) => r.workspaceKey));
    for (const key of this.streaks.keys()) if (!live.has(key)) this.streaks.delete(key);

    const due: string[] = [];
    for (const row of running) {
      const key = row.workspaceKey;
      let idle: boolean;
      try {
        idle = !row.pinned && manager.inFlightCount(key) === 0 && !this.opts.isBusy?.(key);
      } catch (err) {
        idle = false;
        this.opts.logger?.warn('sandbox idle reaper: busy probe threw; treating as busy', {
          key,
          error: String(err),
        });
      }
      const activity = manager.lastActivityAt(key) ?? now;
      let streak = advanceStreak(this.streaks.get(key) ?? NO_STREAK, idle, activity);
      if (streak.since !== null && activity > streak.since) streak = { since: activity };
      this.streaks.set(key, streak);
      if (streakSatisfied(streak, idleMs, now)) due.push(key);
    }

    const done: string[] = [];
    for (const key of due) {
      if (await manager.hibernate(key, 'idle')) {
        done.push(key);
        this.streaks.delete(key);
      }
    }
    return done;
  }
}
