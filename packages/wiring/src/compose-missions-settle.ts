import {
  type MissionGoalApprover,
  type MissionLander,
  yoloActive,
} from '@ethosagent/mission-runner';
import type { Constitution, MissionStoreNoUpdate } from '@ethosagent/types';
import type { ComposeMissionsDeps, MissionsRuntime, SoonResult } from './compose-missions-types';
import { tryAcquireMissionWriteLock } from './mission-write-lock';

/** When `settleGoal` / `landNow` try a busy write lock again; after the last try the tick takes over. */
export const SETTLE_RETRY_MS: readonly number[] = [2_000, 5_000, 10_000, 20_000];

/** What `composeMissions` lends the settle runtime besides its deps. */
export interface SettleRuntimeHost {
  /** The opened ledger's view, the tick's own approver and lander (`buildThinkParts`). */
  built(): {
    view: Pick<MissionStoreNoUpdate, 'findBacklogByGoalId' | 'getMission'>;
    lander: Pick<MissionLander, 'landVerified'> | undefined;
    goalApprover: Pick<MissionGoalApprover, 'settle'> | undefined;
  };
  readConstitution(): Promise<Constitution>;
  /** `composeMissions`' entry-point tracker, so `dispose` waits for a settle in flight. */
  guarded<T>(fn: () => Promise<T>): Promise<T>;
  disposed(): boolean;
  inert(): Promise<boolean>;
}

/**
 * `MissionsRuntime.settleGoal` and `landNow` (A3): each runs its work under the write lock NOW or not at all. One
 * try, no wait (the 15 s wait of a write path would stall the goal runner's hook); a busy lock schedules ONE retry
 * per key at `retryMs[attempt]` (default 2/5/10/20 s), and after the last one the tick takes over. A throw is
 * logged, never rethrown: the callers are a void hook and `onGoalEnded`. `dispose` clears the pending retries.
 * Enforcer of "a YOLO mission never waits for the tick to decide"; pinned by `compose-missions-settle-goal.test.ts`
 * and, for `landNow`, `mission-think-act-e2e.test.ts`.
 */
export function createSettleRuntime(
  deps: Pick<ComposeMissionsDeps, 'dataDir' | 'goalStore' | 'settleRetryMs' | 'log'>,
  d: SettleRuntimeHost,
): Pick<MissionsRuntime, 'settleGoal' | 'landNow'> & { dispose(): void } {
  const keys = new Set<string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const delays = deps.settleRetryMs ?? SETTLE_RETRY_MS;

  function soon(key: string, fn: () => Promise<void>, attempt = 0): Promise<SoonResult> {
    return d.guarded(async (): Promise<SoonResult> => {
      if (d.disposed() || (await d.inert())) return 'skipped';
      const lock = await tryAcquireMissionWriteLock(deps.dataDir, 0);
      if (!lock.ok) {
        const delay = delays[attempt];
        if (delay !== undefined && !d.disposed() && !keys.has(key)) {
          keys.add(key);
          const timer = setTimeout(() => {
            timers.delete(timer);
            keys.delete(key);
            void soon(key, fn, attempt + 1);
          }, delay);
          timer.unref?.();
          timers.add(timer);
        }
        return 'busy';
      }
      try {
        await fn();
      } catch (err) {
        deps.log.warn(`missions: ${key}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        lock.release();
      }
      return 'settled';
    });
  }

  /** Under the lock: the goal's item, its ACTIVE mission, YOLO read now. Anything else decides nothing. */
  async function settleHeld(goalId: string): Promise<void> {
    const b = d.built();
    if (b.goalApprover === undefined) return;
    const item = b.view.findBacklogByGoalId(goalId);
    if (item === null) return;
    const mission = b.view.getMission(item.missionId);
    if (mission === null || mission.state !== 'active') return;
    if (deps.goalStore.get(goalId)?.origin !== `mission:${mission.id}`) return;
    // YOLO off: no decision here; the tick's report (`approveParked`) shows the goal to the owner.
    if (!yoloActive(mission.mode, await d.readConstitution())) return;
    await b.goalApprover.settle(mission, item, true);
  }

  /** Under the lock: the tick's own lander on the ACTIVE mission (the lander itself refuses level < 2). */
  async function landHeld(missionId: string): Promise<void> {
    const b = d.built();
    const mission = b.view.getMission(missionId);
    if (mission === null || mission.state !== 'active') return;
    await b.lander?.landVerified(mission);
  }

  return {
    settleGoal: (goalId) => soon(`settle:${goalId}`, () => settleHeld(goalId)),
    landNow: (missionId) => soon(`land:${missionId}`, () => landHeld(missionId)),
    dispose() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      keys.clear();
    },
  };
}
