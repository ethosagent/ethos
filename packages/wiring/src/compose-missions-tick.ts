import type { MissionRunner, ReportLock, TickResult } from '@ethosagent/mission-runner';
import type { Constitution, MissionStoreNoUpdate, Storage } from '@ethosagent/types';
import type { BreakerSends } from './compose-missions-breaker';
import { holdPass, type MissionGoalHoldDeps } from './compose-missions-hold';
import type { MissionsTickReport } from './compose-missions-types';
import type { WakeRuntime } from './compose-missions-wake';
import { createMissionTickLock } from './mission-tick-lock';
import { tryAcquireMissionWriteLock } from './mission-write-lock';

export interface MissionTickDeps {
  guarded<T>(fn: () => Promise<T>): Promise<T>;
  disposed(): boolean;
  /** True once the store is open. */
  hasBuilt(): boolean;
  readConstitution(): Promise<Constitution>;
  storage: Pick<Storage, 'exists'>;
  dbPath: string;
  dataDir: string;
  build(): { runner: MissionRunner; view: Pick<MissionStoreNoUpdate, 'getMission'> };
  /** The goal runner's hold and resume plus the goal list; absent (the CLI, the web API): no goal is held here. */
  goalHold?: MissionGoalHoldDeps | undefined;
  breakerPass(): Promise<BreakerSends>;
  wake: Pick<WakeRuntime, 'claimDue'>;
  reconcileQuietly(missionId: string, listed: readonly string[]): Promise<void>;
  reportLock: ReportLock;
  /** How long the tick waits to take its lock back after a slow call; default 15 s. */
  writeLockWaitMs?: number;
  /** Aborted by `dispose`. */
  signal: AbortSignal;
  warn(message: string): void;
}

/**
 * The mission tick (`MissionsRuntime.tick`, documented on `composeMissions`). Under the write lock:
 * the runner's decisions, the breaker pass, and the claim of due wakes. After the lock is released:
 * the breaker cards and the report flush.
 */
export function createMissionTick(d: MissionTickDeps): () => Promise<MissionsTickReport> {
  return () =>
    d.guarded(async (): Promise<MissionsTickReport> => {
      if (d.disposed()) return { skipped: 'disposed' };
      const enabled = (await d.readConstitution()).missions?.enabled === true;
      // Disabled with no ledger: nothing to pause, so open nothing and take no lock.
      if (!enabled && !d.hasBuilt() && !(await d.storage.exists(d.dbPath))) {
        return { skipped: 'disabled' };
      }
      const lock = await tryAcquireMissionWriteLock(d.dataDir);
      if (!lock.ok) {
        d.warn(`mission tick skipped: ${lock.message}`);
        return { skipped: 'locked', holderPid: lock.holderPid, message: lock.message };
      }
      let result: TickResult;
      let runner: MissionRunner;
      let sendBreakerCards: BreakerSends;
      let startWakes: () => void = () => {};
      // The Think model calls give the lock back while they run (`outsideTickLock`); git does not.
      const held = createMissionTickLock({
        dataDir: d.dataDir,
        release: lock.release,
        ...(d.writeLockWaitMs !== undefined ? { waitMs: d.writeLockWaitMs } : {}),
      });
      try {
        if (d.disposed()) return { skipped: 'disposed' };
        runner = d.build().runner;
        // Phase 1, under the lock: decide, collect facts, write the report rows.
        result = await held.run(() => runner.tick({ deferReports: true }));
        // The lock could not be taken again after a slow call: this tick holds nothing, so writes nothing.
        if (held.lost()) {
          d.warn('mission tick stopped: the write lock stayed busy after a Think turn');
          return { skipped: 'locked', holderPid: null, message: 'missions_busy' };
        }
        // Task 3.3: trip the breaker for failures settled since the last tick; cards go out below.
        // Park the goals of a mission that cannot act, resume those of one that can (`holdPass`).
        if (d.goalHold) await holdPass(d.goalHold, d.build().view, d.warn);
        sendBreakerCards = await d.breakerPass();
        startWakes = await d.wake.claimDue(); // claims under the lock; the turns start below
        // A mission the tick ended (`stop.ends_on`) holds no initiative, like any ended mission.
        for (const m of result.missions) {
          if (m.outcome === 'ended') await d.reconcileQuietly(m.id, []);
        }
      } catch (err) {
        // A claim made before the failure holds a slot and a hold: start its turns anyway.
        startWakes();
        throw err;
      } finally {
        held.release();
      }
      // Phases 2 and 3, lock released: the sends and the report turns; each store write re-takes the lock.
      try {
        await sendBreakerCards();
        await runner.flushReports({ signal: d.signal, lock: d.reportLock });
      } finally {
        // The woken turns start last and detached: the tick never waits for a 10 minute turn, and a
        // failed send or flush still starts what was claimed (`compose-missions-wake-tick.test.ts`).
        startWakes();
      }
      return { result };
    });
}
