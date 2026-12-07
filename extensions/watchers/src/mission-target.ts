import type { Logger, MissionWakePort, MissionWakeTrigger } from '@ethosagent/types';
import type { WatcherOnChange } from './index';

/**
 * `onChange.mission` (plan missions Task 4.6): the change becomes a wake-up request for one
 * mission instead of a delivery or a personality turn. `trigger` names the charter trigger the
 * watcher stands for; `WakeQueue.enqueue` refuses it unless the charter lists it
 * (`extensions/mission-runner/src/__tests__/mission-wakeups.test.ts`).
 */
export interface WatcherMissionTarget {
  missionId: string;
  trigger: MissionWakeTrigger;
}

/** Why a manager without `missionWake` does not poll a mission watcher. */
export const MISSION_WAKE_UNWIRED = 'mission_wake_unwired' as const;

/**
 * A mission watcher's poll must go through the per-mission `fetchFn` (its network allowlist), and
 * only a manager built with `missionWake` is one (`managerFor` in `packages/wiring/src/mission-triggers.ts`).
 * A manager without it skips the record (never deletes it) so it can never poll the target through
 * the global `fetch`. Enforcer: `__tests__/watcher-mission-target.test.ts`, "a manager built without
 * missionWake never polls ...".
 */
export function pollableHere(
  watcher: { id: string; onChange: WatcherOnChange },
  missionWake: MissionWakePort | undefined,
  logger: Logger,
): boolean {
  if (!watcher.onChange.mission || missionWake) return true;
  logger.warn(`[watchers] ${MISSION_WAKE_UNWIRED}: "${watcher.id}" is not polled by this manager`, {
    component: 'watchers',
    watcherId: watcher.id,
  });
  return false;
}

/**
 * Validates the `onChange` block. A mission target excludes `deliver` and `wake`, so a
 * mission-targeted watcher can never run a personality turn
 * (`__tests__/watcher-mission-target.test.ts`, "validateWatcherInput ...").
 */
export function validateOnChange(onChange: WatcherOnChange | undefined): void {
  const { deliver, wake, mission } = onChange ?? {};
  if (!deliver && !wake && !mission) {
    throw new Error('onChange requires at least one of deliver or wake');
  }
  if (mission && (deliver || wake)) {
    throw new Error('onChange.mission cannot be combined with deliver or wake');
  }
  if (mission && !mission.missionId?.trim()) throw new Error('mission requires missionId');
  if (deliver && (!deliver.platform?.trim() || !deliver.chatId?.trim())) {
    throw new Error('deliver requires explicit platform and chatId');
  }
  if (wake && !wake.personalityId?.trim()) {
    throw new Error('wake requires personalityId');
  }
}

/**
 * Enqueues the change on the mission's wake queue. True when it was queued (a repeat of the same
 * `eventRef` counts); false when no port is wired or the queue refused, so the caller refunds the fire.
 * A throw returns true: the change may have been queued, so the fire is NOT refunded (no free retry).
 */
export async function enqueueMissionWake(
  port: MissionWakePort | undefined,
  watcher: { id: string; target: string },
  mission: WatcherMissionTarget,
  eventRef: string,
  logger: Logger,
): Promise<boolean> {
  if (!port) {
    logger.warn(`[watchers] no mission wake port wired — "${watcher.id}" change dropped`, {
      component: 'watchers',
      watcherId: watcher.id,
    });
    return false;
  }
  try {
    const r = await port.enqueue({
      missionId: mission.missionId,
      source: 'event',
      reason: `watcher ${watcher.id} saw a change in ${watcher.target}`,
      trigger: mission.trigger,
      eventRef,
    });
    if (!r.ok) {
      logger.warn(`[watchers] mission wake for "${watcher.id}" refused: ${r.code}`, {
        component: 'watchers',
        watcherId: watcher.id,
      });
    }
    return r.ok;
  } catch (err) {
    logger.error(`[watchers] mission wake failed for "${watcher.id}"`, {
      component: 'watchers',
      watcherId: watcher.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  }
}
