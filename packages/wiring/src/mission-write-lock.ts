// The cross-process lock around every mission write (plan missions Task 1.7).
//
// `MissionRunner.tick` guards overlap only inside one runner. The gateway and `ethos serve` can each
// run the cron-driven tick on one state dir, and two runners can share one `missions.db`; neither is
// excluded by the runner's in-flight promise. `composeMissions` takes `<dataDir>/missions.write.lock`
// for a whole tick (ONE attempt, `waitMs: 0`: a contended tick is skipped, not queued, because the
// holder is doing exactly the work this tick would) and for every other write path (charter save,
// revalidate, state change), which waits a bounded time. The holder may therefore be a tick OR a
// write, and the refusal says so. A live pid, even this process's own, is never taken over, so a
// second runner in one process is excluded too.
//
// Exception: during a Think model call the tick gives the lock back (`mission-tick-lock.ts`), so
// another process's tick can run in that window. What makes that safe: the plan-items check
// (`MissionPlanner.#stillCurrent`), the newest-premortem id check (`MissionVersions` `stillCurrent`),
// the charter sha and state check (`MissionRunner.#gone`), the merge compare-and-swap with its
// idempotency key (`git_merge`, `merge.ts`). The lander treats `nothing_to_merge` and
// `ledger_in_flight` as landed or in progress, not as a block (`MissionLander`); the tools refuse a
// ledger row as the bare text `ledger_<status>` and `createLandCaller` (`mission-land-caller.ts`)
// maps it to that code (`mission-land-caller.test.ts`).
//
// No raw `node:fs` of its own: a caller of `acquireSentinelLock` (backup/sentinel-lock.ts), like
// gateway-lock.ts. Pinned by `__tests__/compose-missions.test.ts` ("two runners on one db ...",
// "a busy lock names the holder and how to clear it").

import { join } from 'node:path';
import { acquireSentinelLock } from './backup/sentinel-lock';

/** A body with no readable pid is stale past this. */
const UNREADABLE_STALE_MS = 60_000;

export function missionWriteLockPath(dataDir: string): string {
  return join(dataDir, 'missions.write.lock');
}

/** Same wording as `gatewayLockRefusal`: who holds it, and how to clear it when nobody does. */
export function missionWriteLockRefusal(dataDir: string, holderPid: number | null): string {
  const holder = holderPid === null ? 'pid unknown' : `pid ${holderPid}`;
  return (
    `Another Ethos process is writing missions for ${dataDir} (${holder}): a mission tick, ` +
    'charter save or state change holds the lock. Wait for it, or check that process. ' +
    `If no such process exists, remove ${missionWriteLockPath(dataDir)}.`
  );
}

export type MissionWriteLock =
  | { ok: true; release: () => void }
  | { ok: false; holderPid: number | null; message: string };

/**
 * Resolves to the lock's `release`, or to the holder's pid and the refusal text when another holder
 * keeps it past `waitMs` (default: one attempt). Other errors propagate.
 */
export async function tryAcquireMissionWriteLock(
  dataDir: string,
  waitMs = 0,
): Promise<MissionWriteLock> {
  let refusedBy: number | null | undefined;
  try {
    const release = await acquireSentinelLock({
      lockPath: missionWriteLockPath(dataDir),
      timeoutMs: waitMs,
      retryMs: 25,
      unreadableStaleMs: UNREADABLE_STALE_MS,
      refusal: (pid) => {
        refusedBy = pid;
        return missionWriteLockRefusal(dataDir, pid);
      },
    });
    return { ok: true, release };
  } catch (err) {
    if (refusedBy !== undefined) {
      return {
        ok: false,
        holderPid: refusedBy,
        message: missionWriteLockRefusal(dataDir, refusedBy),
      };
    }
    throw err;
  }
}
