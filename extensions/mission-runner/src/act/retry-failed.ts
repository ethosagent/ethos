import type { Mission, MissionStoreNoUpdate } from '@ethosagent/types';
import { currentVersion } from '../current-version';
import { AUTO_RETRIES, retryCounts, skipRequested } from '../retry-item';
import type { MissionStateMachine } from '../state-machine';
import { lastGoalError } from '../tell/blocked';

export interface RetryFailedDeps {
  store: Pick<MissionStoreNoUpdate, 'listBacklog' | 'listVersions' | 'listEvents'>;
  /** `skipByMission` absent: an item past its retries stays `failed` for the owner, as before the skip existed. */
  machine: Pick<MissionStateMachine, 'retryByMission'> &
    Partial<Pick<MissionStateMachine, 'skipByMission'>>;
}

/**
 * YOLO's answer to a goal that failed: each `failed` item of the CURRENT version goes back to
 * `adopted` as `mission:auto` with the reason `retry n of 2`, at most `AUTO_RETRIES` times per item
 * (the machine refuses a third, `retry_limit`). The rank is kept, so `ActBridge.#startGoals` runs
 * the item before later-ranked ones. Standard mode never calls this: its owner retries. Returns the
 * retried item ids.
 *
 * Skip (owner decision 3, plan A2): an item whose retries are spent, or whose last goal the mission's review
 * asked to skip (`skipRequested`: `MissionGoalApprover`'s `item_skip` decision on that goal), is skipped instead
 * (`skipByMission`: `rejected` with a loud `fyi`), so the version goes on without it. A goal that failed to
 * seed its box (`mission_seed_failed`) is a setup problem: never skipped, it stays `failed` for the owner. Pinned by
 * `retry-item.test.ts` and `skip-item.test.ts`.
 */
export function retryFailedItems(deps: RetryFailedDeps, mission: Mission): string[] {
  const { store, machine } = deps;
  const current = currentVersion(store.listVersions(mission.id));
  if (current === undefined) return [];
  const events = store.listEvents(mission.id);
  const out: string[] = [];
  const failed = store
    .listBacklog(mission.id, 'failed')
    .filter((i) => i.versionId === current.versionId)
    .sort((a, b) => a.rank - b.rank);
  for (const item of failed) {
    const { auto } = retryCounts(events, item.id);
    const asked = item.goalId !== null && skipRequested(events, item.goalId);
    // A goal that could not even seed its box is a setup problem, not the work's: it stays `failed`, and
    // `BlockedTracker` names the fix (`item_failed`).
    const setup = lastGoalError(events, item.id)?.startsWith('mission_seed_failed') === true;
    if (asked || (auto >= AUTO_RETRIES && !setup)) {
      machine.skipByMission?.(
        mission.id,
        item.id,
        asked
          ? `the mission's review of goal ${item.goalId} found nothing a retry could fix`
          : `the goal failed after ${AUTO_RETRIES} retries`,
      );
      continue;
    }
    if (auto >= AUTO_RETRIES) continue;
    const reason = `retry ${auto + 1} of ${AUTO_RETRIES}`;
    machine.retryByMission(mission.id, item.id, 'mission:auto', reason);
    out.push(item.id);
  }
  return out;
}
