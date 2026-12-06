// The cross-process lock around one mission tick (plan missions Task 1.7).
//
// `MissionRunner.tick` guards overlap only inside one runner. The gateway and `ethos serve` can each
// run the cron-driven tick on one state dir, and two runners can share one `missions.db`; neither is
// excluded by the runner's in-flight promise. `composeMissions` takes `<dataDir>/missions.tick.lock`
// for the whole of a tick, ONE attempt (`timeoutMs: 0`): a contended tick is skipped, not queued,
// because the holder is doing exactly the work this tick would. Every other mission write path
// (`composeMissions` save, revalidate, transition) takes the same lock, waiting a bounded time. A live pid, even this process's own,
// is never taken over, so a second runner in one process is excluded too.
//
// No raw `node:fs` of its own: a caller of `acquireSentinelLock` (backup/sentinel-lock.ts), like
// gateway-lock.ts. Pinned by `__tests__/compose-missions.test.ts` ("two runners on one db ...").

import { join } from 'node:path';
import { acquireSentinelLock } from './backup/sentinel-lock';

/** A body with no readable pid is stale past this. */
const UNREADABLE_STALE_MS = 60_000;

export function missionTickLockPath(dataDir: string): string {
  return join(dataDir, 'missions.tick.lock');
}

/**
 * Resolves to the lock's `release`, or `null` when another holder keeps it past `waitMs` (default: one
 * attempt). Other errors propagate. The tick uses one attempt; a mission write path (charter save,
 * state change) waits, because exactly ONE process may write mission rows at a time.
 */
export async function tryAcquireMissionTickLock(
  dataDir: string,
  waitMs = 0,
): Promise<(() => void) | null> {
  let held = false;
  try {
    return await acquireSentinelLock({
      lockPath: missionTickLockPath(dataDir),
      timeoutMs: waitMs,
      retryMs: 25,
      unreadableStaleMs: UNREADABLE_STALE_MS,
      refusal: () => {
        held = true;
        return 'another mission tick holds missions.tick.lock';
      },
    });
  } catch (err) {
    if (held) return null;
    throw err;
  }
}
